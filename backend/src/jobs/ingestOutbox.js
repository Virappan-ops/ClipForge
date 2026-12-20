import { randomUUID } from 'node:crypto';
import { IngestOutbox } from '../models/media.js';
import { Job } from '../models/operations.js';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';

export const ingestSteps = Object.freeze(['probe', 'thumbnail', 'proxy', 'audio']);

export async function createIngestOutbox(userId, videoId) {
  const steps = Object.fromEntries(ingestSteps.map((step) => [step, 'pending']));
  return IngestOutbox.create({ userId, videoId, generationId: randomUUID(), steps });
}

export function ingestJobId(outbox, step) {
  return `ingest-${outbox._id}-${step}`;
}

// The caller holds the source deletion lease and durable deletion journal.
export async function clearIngestDeliveries(key, verifyOwnership) {
  const rows = await IngestOutbox.find(key).lean();
  if (!rows.length) {
    const progress = { userId: key.userId, queue: 'ingest', $or: [
      { videoId: key.videoId }, { refType: 'Video', refId: key.videoId },
    ] };
    await verifyOwnership();
    await Job.deleteMany(progress);
    if (await Job.exists(progress)) throw new Error('Ingest progress cleanup was not confirmed');
    return;
  }
  const connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false,
    connectTimeout: 3000, commandTimeout: 5000, retryStrategy: () => null });
  const queue = new Queue('clipforge-ingest', { connection });
  connection.on('error', () => {});
  queue.on('error', () => {});
  try {
    if (rows.length) await queue.waitUntilReady();
    for (const row of rows) {
      for (const step of ingestSteps) {
        const id = ingestJobId(row, step);
        const job = await queue.getJob(id);
        if (job) {
          if (job.data.userId !== String(key.userId) || job.data.videoId !== String(key.videoId) ||
              job.data.outboxId !== String(row._id) || job.data.generationId !== row.generationId || job.data.step !== step) {
            throw new Error('Ingest delivery ownership could not be confirmed');
          }
          await verifyOwnership();
          await job.remove(); // Locked executions fail closed; retain the journal.
        }
        if (await queue.getJob(id)) throw new Error('Ingest delivery cleanup was not confirmed');
      }
      await verifyOwnership();
      await IngestOutbox.deleteOne({ ...key, _id: row._id, generationId: row.generationId });
    }
    await verifyOwnership();
    const progress = { userId: key.userId, queue: 'ingest', $or: [
      { videoId: key.videoId }, { refType: 'Video', refId: key.videoId },
      { outboxId: { $in: rows.map(row => row._id) } },
    ] };
    await Job.deleteMany(progress);
    if (await IngestOutbox.exists(key) || await Job.exists(progress)) {
      throw new Error('Ingest metadata cleanup was not confirmed');
    }
  } finally {
    try { await queue.close(); } finally { connection.disconnect(); }
  }
}

export async function markIngestStep(outbox, step, state, lastError) {
  if (!ingestSteps.includes(step) || !['pending', 'queued', 'completed', 'needs_review'].includes(state)) {
    throw new Error('Invalid ingest step state');
  }
  const update = { $set: { [`steps.${step}`]: state } };
  if (lastError) update.$set.lastError = String(lastError).slice(0, 500);
  const result = await IngestOutbox.updateOne({ _id: outbox._id, userId: outbox.userId,
    videoId: outbox.videoId, generationId: outbox.generationId }, update);
  if (result.matchedCount !== 1) throw new Error('Ingest outbox update was not confirmed');
}
