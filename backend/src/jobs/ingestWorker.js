import { ownedJob, withAccount } from '../services/accountLifecycle.js';
import mongoose from 'mongoose';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { IngestOutbox, Video, VideoDeletionJournal, VideoLease } from '../models/media.js';
import { withSourceAdmission } from './sourceAdmission.js';
import { claimVideoLease, heartbeatVideoLease, releaseVideoLease } from './videoLease.js';
import { ingestJobId, ingestSteps, markIngestStep } from './ingestOutbox.js';
import { ingestStep } from './ingestMedia.js';
import { recordIngestProgress } from './ingestProgress.js';

const queueName = 'clipforge-ingest';
const pollMs = 5_000;

async function allowed(outbox) {
  const key = { userId: outbox.userId, videoId: outbox.videoId };
  if (await VideoDeletionJournal.exists(key)) return false;
  if (await VideoLease.exists({ ...key, kind: 'delete' })) return false;
  return Boolean(await Video.exists({ _id: outbox.videoId, userId: outbox.userId,
    status: { $ne: 'deleting' } }));
}

export async function dispatchIngestOutbox(queue) {
  const rows = await IngestOutbox.find({}).lean();
  let firstError;
  for (const outbox of rows) {
    try {
      await withAccount(outbox.userId,'dispatch',() => withSourceAdmission(outbox.userId, [outbox.videoId], async () => {
      if (!await allowed(outbox)) return;
      for (const step of ingestSteps) {
        const state = outbox.steps?.[step];
        if (state === 'completed') continue;
        if (state === 'needs_review') break;
        if (state !== 'pending' && state !== 'queued') break;
        const jobId = ingestJobId(outbox, step);
        const existing = await queue.getJob(jobId);
        if (existing && await existing.getState?.() === 'failed' && existing.attemptsMade >= 3) {
          await markIngestStep(outbox, step, 'needs_review', 'BullMQ retries exhausted');
          await recordIngestProgress(outbox, step, 'needs_review', existing.attemptsMade,
            'BullMQ retries exhausted');
          break;
        }
        if (!existing) {
          await queue.add(step, { outboxId: String(outbox._id), userId: String(outbox.userId),
            videoId: String(outbox.videoId), generationId: outbox.generationId, step },
          { jobId, attempts: 3, backoff: { type: 'exponential', delay: 1_000 },
            removeOnComplete: true, removeOnFail: false });
        }
        if (state === 'pending') await markIngestStep(outbox, step, 'queued');
        await recordIngestProgress(outbox, step, 'queued');
        break;
      }
      }));
    } catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') firstError ||= error; }
  }
  if (firstError) throw firstError;
}

export const processIngestJob = ownedJob('ingestWorker', runJob);
async function runJob(job, _token, workerSignal) {
  const { outboxId, userId, videoId, generationId, step } = job.data;
  if (!mongoose.isValidObjectId(outboxId) || !mongoose.isValidObjectId(userId) ||
      !mongoose.isValidObjectId(videoId) || !ingestSteps.includes(step)) throw new Error('Invalid ingest job');
  const outbox = await IngestOutbox.findOne({ _id: outboxId, userId, videoId, generationId });
  if (!outbox) return { skipped: 'outbox missing' };
  if (outbox.steps?.[step] === 'completed') return { skipped: 'already completed' };
  if (!await allowed(outbox)) return { skipped: 'video missing or deletion pending' };
  const lease = await claimVideoLease(userId, videoId, 'ingest');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  workerSignal?.addEventListener('abort', cancel, { once: true });
  const heartbeat = heartbeatVideoLease(lease, cancel);
  try {
    await heartbeat.verify();
    if (!await allowed(outbox)) return { skipped: 'deletion pending' };
    const video = await Video.findOne({ _id: videoId, userId, status: { $ne: 'deleting' } });
    if (!video) return { skipped: 'video missing' };
    await recordIngestProgress(outbox, step, 'processing', (job.attemptsMade ?? 0) + 1);
    const result = await ingestStep(video, step,
      { signal: controller.signal, verify: heartbeat.verify });
    await heartbeat.verify();
    if (!await allowed(outbox)) throw new Error('Deletion state changed during ingest');
    await markIngestStep(outbox, step, 'completed');
    await recordIngestProgress(outbox, step, 'completed', (job.attemptsMade ?? 0) + 1);
    return result;
  } catch (error) {
    await recordIngestProgress(outbox, step, 'retrying', (job.attemptsMade ?? 0) + 1,
      error.message);
    throw error;
  } finally {
    workerSignal?.removeEventListener('abort', cancel);
    await heartbeat.stop();
    await releaseVideoLease(lease);
  }
}

export async function startIngestWorker() {
  await mongoose.connect(env.mongoUri);
  const workerRedis = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  const producerRedis = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1,
    enableOfflineQueue: false });
  const queue = new Queue(queueName, { connection: producerRedis });
  const worker = new Worker(queueName, processIngestJob,
    { connection: workerRedis, concurrency: 2 });
  worker.on('error', (error) => console.error('Ingest worker error:', error.message));
  worker.on('failed', (job, error) => {
    console.error(`Ingest job ${job?.id || 'unknown'} failed: ${error.message}`);
    if (job?.attemptsMade >= 3) {
      void withAccount(job.data.userId,'ingestFailure',()=>withSourceAdmission(job.data.userId, [job.data.videoId], () => IngestOutbox.findOne({ _id: job.data.outboxId, userId: job.data.userId,
        videoId: job.data.videoId, generationId: job.data.generationId })
        .then(async (outbox) => {
          if (!outbox || !await allowed(outbox)) return;
          await markIngestStep(outbox, job.data.step, 'needs_review', error.message);
          await recordIngestProgress(outbox, job.data.step, 'needs_review',
            job.attemptsMade, error.message);
        })))
        .catch((markError) => console.error('Could not mark ingest for review:', markError.message));
    }
  });
  await worker.waitUntilReady();
  const poll = async () => {
    try { await dispatchIngestOutbox(queue); }
    catch (error) { console.error('Ingest outbox dispatch failed:', error.message); }
  };
  await poll();
  const timer = setInterval(() => { void poll(); }, pollMs);
  console.log(`Ingest worker started; outbox polling every ${pollMs} ms`);
  return async () => {
    clearInterval(timer);
    await worker.close();
    await queue.close();
    await workerRedis.quit();
    await producerRedis.quit();
    await mongoose.disconnect();
  };
}
