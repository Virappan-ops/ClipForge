import { withAccount } from '../services/accountLifecycle.js';
import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { AnalysisRun } from '../models/media.js';
import { User } from '../models/user.js';
import { activeStatuses, availableVideo, withAnalysisLease } from '../modules/analysis/analysis.service.js';

export const analysisQueueName = 'clipforge-analyze';
export const analysisAttempts = 3;
export const analysisJobId = (runId, delivery) => `analysis-${runId}-${delivery}`;

export function openAnalysisQueue() {
  const connection = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, enableOfflineQueue: false,
    connectTimeout: 3000, commandTimeout: 5000, retryStrategy: () => null });
  const queue = new Queue(analysisQueueName, { connection });
  const logError = (error) => console.error('Analysis queue connection failed:', error.message);
  connection.on('error', logError);
  queue.on('error', logError);
  return { queue, close: async () => {
    try { await queue.close(); }
    finally { connection.disconnect(); }
  } };
}

export async function dispatchAnalysisOutbox(queue) {
  // Discover account IDs first. All run queries and updates are owner-scoped.
  for await (const { _id: userId } of User.find().select('_id').lean().cursor()) {
    try {
      await withAccount(userId,'dispatch', async () => {
        const runs = AnalysisRun.find({ userId, status: { $in: activeStatuses } }).select('videoId delivery').lean();
        for await (const run of runs.cursor()) {
          const jobId = analysisJobId(run._id, run.delivery);
          if (await queue.getJob(jobId)) continue;
          const key = { userId, videoId: run.videoId };
          try {
            await withAnalysisLease(key, async (verify) => {
              await availableVideo(key);
              if (!await AnalysisRun.exists({ ...key, _id: run._id, delivery: run.delivery,
                status: { $in: activeStatuses } })) return;
              await verify();
              await queue.add('analysis', { runId: String(run._id), userId: String(userId),
                videoId: String(run.videoId), delivery: run.delivery }, {
                jobId, attempts: analysisAttempts, backoff: { type: 'exponential', delay: 1000 },
                removeOnComplete: { age: 3600, count: 100 }, removeOnFail: { age: 3600, count: 100 },
              });
            });
          } catch (error) {
            if (![404, 409].includes(error.status)) throw error;
          }
        }
      });
    } catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') throw error; }
  }
}

export async function clearAnalysisDeliveries(key, verifyOwnership) {
  const runs = await AnalysisRun.find(key).select('delivery').lean();
  if (!runs.some(({ delivery }) => delivery > 0)) return;
  const { queue, close } = openAnalysisQueue();
  try {
    await queue.waitUntilReady();
    for (const run of runs) {
      for (let delivery = 1; delivery <= run.delivery; delivery++) {
        const jobId = analysisJobId(run._id, delivery);
        const job = await queue.getJob(jobId);
        if (job) {
          if (job.data.runId !== String(run._id) || job.data.videoId !== String(key.videoId) ||
              job.data.userId !== String(key.userId) || job.data.delivery !== delivery) {
            throw new Error('Analysis queue delivery ownership could not be confirmed');
          }
          await verifyOwnership();
          await job.remove();
        }
        if (await queue.getJob(jobId)) throw new Error('Analysis queue cleanup was not confirmed');
      }
    }
  } finally { await close(); }
}
