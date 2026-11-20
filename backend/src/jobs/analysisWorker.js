import mongoose from 'mongoose';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { AnalysisRun } from '../models/media.js';
import { activeStatuses, assertSource, availableVideo, enginePayload, saveArtifact,
  withAnalysisLease } from '../modules/analysis/analysis.service.js';
import { parseResult } from '../modules/analysis/analysis.validation.js';
import { analysisAttempts, analysisQueueName, dispatchAnalysisOutbox } from './analysisOutbox.js';
import { recordAnalysisProgress } from './analysisProgress.js';
import { createEngineClient } from './aiEngineClient.js';

function scope(job) {
  const { runId, userId, videoId, delivery } = job.data;
  if (![runId, userId, videoId].every(mongoose.isObjectIdOrHexString) ||
      !Number.isSafeInteger(delivery) || delivery < 1) throw new UnrecoverableError('Invalid analysis delivery');
  return { _id: runId, userId, videoId, delivery };
}

async function updateRun(filter, update) {
  const result = await AnalysisRun.updateOne(filter, update);
  if (result.matchedCount !== 1) throw new Error('Analysis delivery no longer exists');
}

export async function processAnalysisJob(job, { engine = createEngineClient(), workerSignal } = {}) {
  const key = scope(job);
  const pending = { ...key, status: { $in: activeStatuses } };
  // A stale queued message has no authority after its Mongo delivery is deleted.
  if (!await AnalysisRun.exists(pending)) return { skipped: 'Analysis inactive' };
  return withAnalysisLease(key, async (verify, signal) => {
    const run = await AnalysisRun.findOne(pending).lean();
    if (!run) return { skipped: 'Analysis inactive' };
    const attempts = (job.attemptsMade ?? 0) + 1;
    const completed = new Set(run.stages.filter((stage) => stage.status === 'completed').map((stage) => stage.name));
    let currentStage = run.params.stages.find((stage) => !completed.has(stage));
    let submitting = run.submitting;
    try {
      const video = await availableVideo(key);
      assertSource(run, video);
      if (submitting) throw new UnrecoverableError('A prior AI engine submission could not be confirmed');
      for (const stage of run.params.stages) {
        if (completed.has(stage)) continue;
        currentStage = stage;
        if (run.engineJobId && run.engineStage !== stage) throw new UnrecoverableError('Unexpected engine checkpoint');
        const stageKey = { ...key, 'stages.name': stage };
        await verify();
        await updateRun(stageKey, { $set: { status: 'processing', 'stages.$.status': 'processing',
          'stages.$.startedAt': new Date(), 'stages.$.error': '' }, $unset: { 'stages.$.endedAt': 1 } });
        await recordAnalysisProgress(run, 'processing', completed.size, attempts);
        const payload = await enginePayload(run, stage);
        if (!run.engineJobId) {
          await verify();
          await updateRun(key, { $set: { submitting: true, engineStage: stage }, $unset: { engineCompleted: 1 } });
          submitting = true;
          run.engineJobId = await engine.submit(payload, signal);
          await verify();
          await updateRun(key, { $set: { engineJobId: run.engineJobId }, $unset: { submitting: 1 } });
          submitting = false;
        }
        const raw = await engine.poll(run.engineJobId, stage, signal);
        await verify();
        await updateRun(key, { $set: { engineCompleted: true } });
        const result = parseResult(stage, raw);
        await saveArtifact(run, stage, result, payload, verify, run.engineJobId);
        await verify();
        await updateRun(stageKey, { $set: { 'stages.$.status': 'completed', 'stages.$.endedAt': new Date() },
          $unset: { engineJobId: 1, engineStage: 1, engineCompleted: 1 } });
        run.engineJobId = undefined;
        completed.add(stage);
      }
      await verify();
      await updateRun(key, { $set: { status: 'completed' } });
      await recordAnalysisProgress(run, 'completed', completed.size, attempts);
      return { completed: [...completed] };
    } catch (error) {
      await verify();
      const disposition = error.disposition;
      const rejected = disposition === 'rejected';
      const artifactStarted = run.stages.some(({ name, artifactJobId }) => name === currentStage && artifactJobId);
      const needsReview = (!rejected && submitting) || error instanceof UnrecoverableError ||
        disposition === 'missing' || (artifactStarted && disposition === 'failed');
      const final = needsReview || rejected || attempts >= analysisAttempts;
      const status = needsReview ? 'needs_review' : final ? 'failed' : 'retrying';
      const message = String(error.message || 'Analysis failed').slice(0, 500);
      const set = { status };
      if (currentStage && !completed.has(currentStage)) {
        set['stages.$.status'] = status;
        set['stages.$.error'] = message;
        set['stages.$.endedAt'] = new Date();
      }
      const filter = set['stages.$.status'] ? { ...key, 'stages.name': currentStage } : key;
      const update = { $set: set };
      if (!needsReview && (rejected || disposition === 'failed')) {
        update.$unset = { submitting: 1, engineJobId: 1, engineStage: 1, engineCompleted: 1 };
      }
      await updateRun(filter, update);
      await recordAnalysisProgress(run, status, completed.size, attempts, message);
      if (needsReview || rejected) throw new UnrecoverableError(message);
      throw error;
    }
  }, workerSignal);
}

export async function startAnalysisWorker() {
  const producer = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false,
    connectTimeout: 3000, commandTimeout: 5000 });
  const consumer = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(analysisQueueName, { connection: producer });
  let worker, timer, polling;
  const close = async () => {
    clearInterval(timer);
    await polling;
    await worker?.close();
    await queue.close();
    producer.disconnect();
    consumer.disconnect();
  };
  try {
    await queue.waitUntilReady();
    await queue.setGlobalConcurrency(1);
    const engine = createEngineClient();
    worker = new Worker(analysisQueueName,
      (job, _token, workerSignal) => processAnalysisJob(job, { engine, workerSignal }),
      { connection: consumer, concurrency: 1 });
    worker.on('error', (error) => console.error('Analysis worker error:', error.message));
    worker.on('failed', (job, error) => {
      if (!job || job.attemptsMade < analysisAttempts) return;
      let key;
      try { key = scope(job); } catch { return; }
      // Lease acquisition or interruption can fail before the processor can
      // update the run. No upsert here: a deleted delivery stays deleted.
      void AnalysisRun.updateOne({ ...key, status: { $in: activeStatuses } },
        { $set: { status: 'needs_review' } })
        .catch((failure) => console.error('Analysis delivery recovery failed:', failure.message));
      console.error('Analysis delivery exhausted:', error.message);
    });
    await worker.waitUntilReady();
    const poll = () => {
      polling ??= dispatchAnalysisOutbox(queue)
        .catch((error) => console.error('Analysis outbox dispatch failed:', error.message))
        .finally(() => { polling = undefined; });
    };
    poll();
    timer = setInterval(poll, 5000);
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
