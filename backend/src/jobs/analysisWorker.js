import { ownedJob, withAccount } from '../services/accountLifecycle.js';
import mongoose from 'mongoose';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { AnalysisRun } from '../models/media.js';
import { User } from '../models/user.js';
import { activeStatuses, assertSource, availableVideo, enginePayload, saveArtifact,
  withAnalysisLease } from '../modules/analysis/analysis.service.js';
import { parseResult } from '../modules/analysis/analysis.validation.js';
import { analysisAttempts, analysisJobId, analysisQueueName, dispatchAnalysisOutbox } from './analysisOutbox.js';
import { recordAnalysisProgress } from './analysisProgress.js';
import { createEngineClient } from './aiEngineClient.js';

function scope(job) {
  const { runId, userId, videoId, delivery } = job.data ?? {};
  if (![runId, userId, videoId].every(mongoose.isObjectIdOrHexString) ||
      !Number.isSafeInteger(delivery) || delivery < 1) throw new UnrecoverableError('Invalid analysis delivery');
  return { _id: runId, userId, videoId, delivery };
}

async function classifyDeliveryOwner(job) {
  const key = scope(job);
  const user = await User.findOne({ _id: key.userId })
    .readConcern('majority')
    .select('_id deletionState')
    .lean();
  if (user === null) {
    const run = await AnalysisRun.findOne({ _id: key._id, userId: key.userId, videoId: key.videoId })
      .readConcern('majority')
      .select('_id')
      .lean();
    return run === null ? { status: 'deleted', key } : { status: 'orphaned_run', key };
  }
  return user.deletionState === 'deleting'
    ? { status: 'deleting', key }
    : { status: 'active', key };
}

export async function reconcileOrphanedAnalysisDeliveries(queue) {
  let checked = 0;
  let removed = 0;
  let skipped = 0;
  const candidates = await queue.getJobs(['waiting', 'delayed', 'prioritized', 'failed'], 0, 100);
  for (const job of candidates) {
    if (!job) continue;
    checked += 1;
    try {
      const key = scope(job);
      if (job.id !== analysisJobId(key._id, key.delivery)) {
        skipped += 1;
        continue;
      }
      const classification = await classifyDeliveryOwner(job);
      if (classification.status !== 'deleted') {
        skipped += 1;
        continue;
      }
      const current = await queue.getJob(job.id);
      if (!current || await current.getState() === 'active') {
        skipped += 1;
        continue;
      }
      const currentKey = scope(current);
      if (String(currentKey.userId) !== String(key.userId) ||
          String(currentKey._id) !== String(key._id) ||
          currentKey.delivery !== key.delivery) {
        skipped += 1;
        continue;
      }
      await current.remove();
      removed += 1;
    } catch (error) {
      skipped += 1;
      console.error(`Orphaned analysis delivery check skipped for ${job?.id || 'unknown'}:`, error.message);
    }
  }
  return { checked, removed, skipped };
}

async function updateRun(filter, update) {
  const result = await AnalysisRun.updateOne(filter, update);
  if (result.matchedCount !== 1) throw new Error('Analysis delivery no longer exists');
}

const runOwnedJob = ownedJob('analysisWorker', runJob);
export async function processAnalysisJob(job, ...args) {
  try {
    return await runOwnedJob(job, ...args);
  } catch (error) {
    if (error?.code === 'ACCOUNT_UNAVAILABLE') {
      const classification = await classifyDeliveryOwner(job).catch(() => null);
      if (classification?.status === 'deleted') {
        throw new UnrecoverableError('Account no longer exists');
      }
    }
    throw error;
  }
}
async function runJob(job, { engine = createEngineClient(), workerSignal } = {}) {
  const key = scope(job);
  const pending = { ...key, status: { $in: activeStatuses } };
  // A stale queued message has no authority after its Mongo delivery is deleted.
  if (!await AnalysisRun.exists(pending)) return { skipped: 'Analysis inactive' };
  return withAnalysisLease(key, async (verify, signal) => {
    const run = await AnalysisRun.findOne(pending).lean();
    if (!run) return { skipped: 'Analysis inactive' };
    const attempts = (job.attemptsMade ?? 0) + 1;
    const completed = new Set(
      run.stages
        .filter((stage) => stage.status === 'completed' ||
          (stage.name === 'vision' && ['partial', 'failed', 'unavailable'].includes(stage.status)))
        .map((stage) => stage.name),
    );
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
        if (stage === 'vision' && !run.engineJobId && payload.params.windows.length === 0) {
          const emptyVision = { requestedFrames: 0, labeledFrames: 0, failedFrames: [], labels: [] };
          await verify();
          await updateRun(stageKey, {
            $set: { 'stages.$.status': 'completed', 'stages.$.endedAt': new Date(), vision: emptyVision },
          });
          run.vision = emptyVision;
          completed.add('vision');
          continue;
        }

        const executeStage = async () => {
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
          const result = parseResult(stage, raw, { mode: run.mode || 'standard' });
          await saveArtifact(run, stage, result, payload, verify, run.engineJobId);
          return result;
        };

        if (stage === 'vision') {
          try {
            const result = await executeStage();
            const failedCount = result.failedFrames?.length ?? 0;
            const labeledCount = result.labels.length;
            const requestedFrames = result.requestedFrames ?? (labeledCount + failedCount);
            const allFailed = requestedFrames > 0 && labeledCount === 0;
            const stageStatus = allFailed ? 'failed' : failedCount > 0 ? 'partial' : 'completed';
            const firstFailure = result.failedFrames?.[0]?.error;
            const stageError = allFailed
              ? `${failedCount} of ${requestedFrames} frames failed validation; kept 0 labeled frames${firstFailure ? ` (${firstFailure})` : ''}`
              : failedCount > 0
                ? `${failedCount} of ${requestedFrames} frames failed validation; kept ${labeledCount} labeled frames`
                : '';
            run.vision = {
              requestedFrames,
              labeledFrames: labeledCount,
              failedFrames: result.failedFrames ?? [],
              promptVersion: result.promptVersion,
              videoHash: result.videoHash,
              labels: result.labels,
              ...(result.providerUsed ? { providerUsed: result.providerUsed } : {}),
              ...(result.modelUsed ? { modelUsed: result.modelUsed } : {}),
              ...(result.coverage ? { coverage: result.coverage } : {}),
              ...(allFailed ? { error: stageError } : {}),
            };
            await verify();
            await updateRun(stageKey, {
              $set: {
                'stages.$.status': stageStatus,
                'stages.$.error': stageError.slice(0, 500),
                'stages.$.endedAt': new Date(),
                vision: run.vision,
              },
              $unset: { engineJobId: 1, engineStage: 1, engineCompleted: 1 },
            });
            run.engineJobId = undefined;
            completed.add('vision');
          } catch (visionError) {
            if (signal?.aborted || visionError?.code === 'ACCOUNT_UNAVAILABLE' ||
                visionError?.message === 'Analysis delivery no longer exists') {
              throw visionError;
            }
            await verify();
            const message = String(visionError?.message || 'Vision analysis failed').slice(0, 500);
            const stageStatus = visionError?.disposition === 'rejected' ? 'unavailable' : 'failed';
            const fallbackVision = {
              requestedFrames: payload.params.windows.length,
              labeledFrames: 0,
              failedFrames: [],
              error: message,
              labels: [],
            };
            await updateRun(stageKey, {
              $set: {
                'stages.$.status': stageStatus,
                'stages.$.error': message,
                'stages.$.endedAt': new Date(),
                vision: fallbackVision,
              },
              $unset: { submitting: 1, engineJobId: 1, engineStage: 1, engineCompleted: 1 },
            });
            submitting = false;
            run.engineJobId = undefined;
            run.vision = fallbackVision;
            completed.add('vision');
          }
          continue;
        }

        const result = await executeStage();
        await verify();
        await updateRun(stageKey, { $set: { 'stages.$.status': 'completed', 'stages.$.endedAt': new Date() },
          $unset: { engineJobId: 1, engineStage: 1, engineCompleted: 1 } });
        if (stage === 'score' && (run.mode || 'standard') === 'enhanced') {
          const summary = result.rerankSummary ?? {
            status: result.rerankEnabled ? 'completed' : 'unavailable',
            attempted: 0,
            completed: 0,
            failed: 0,
            errors: [],
          };
          const rerankStatus = ['completed', 'partial', 'skipped'].includes(summary.status)
            ? summary.status
            : 'unavailable';
          const shortSource = payload.params.analysis?.duration < 15;
          const rerankError = summary.errors?.[0] ||
            (summary.status === 'partial'
              ? `Reranked ${summary.completed} of ${summary.attempted} moments`
              : summary.status === 'skipped'
                ? (shortSource
                  ? 'Source duration is under the 15s minimum clip length; no eligible moments selected for reranking'
                  : 'No eligible moments selected for reranking')
                : '');
          await updateRun({ ...key, 'stages.name': 'rerank' }, {
            $set: {
              'stages.$.status': rerankStatus,
              'stages.$.error': String(rerankError).slice(0, 500),
              'stages.$.endedAt': new Date(),
            },
          });
        }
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
    worker.on('failed', async (job, error) => {
      if (!job || job.attemptsMade < analysisAttempts) return;
      let classification;
      try {
        classification = await classifyDeliveryOwner(job);
      } catch (lookupError) {
        console.error('Analysis delivery failure classification failed:', lookupError.message);
        return;
      }
      const { key, status } = classification;
      if (status === 'deleted') {
        try {
          if (job.id === analysisJobId(key._id, key.delivery)) {
            await job.remove();
          }
        } catch (removeError) {
          console.error('Could not remove orphaned analysis delivery:', removeError.message);
        }
        return;
      }
      if (status === 'deleting' || status === 'orphaned_run') {
        return;
      }
      // Lease acquisition or interruption can fail before the processor can
      // update the run. No upsert here: a deleted delivery stays deleted.
      void withAccount(key.userId,'analysis-failed',()=>AnalysisRun.updateOne({ ...key, status: { $in: activeStatuses } },
        { $set: { status: 'needs_review' } }))
        .catch((failure) => console.error('Analysis delivery recovery failed:', failure.message));
      console.error('Analysis delivery exhausted:', error.message);
    });
    await worker.waitUntilReady();
    const poll = () => {
      polling ??= Promise.resolve()
        .then(() => reconcileOrphanedAnalysisDeliveries(queue))
        .then(() => dispatchAnalysisOutbox(queue))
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
