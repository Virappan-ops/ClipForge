import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { Edit, Short } from '../models/shorts.js';
import { User } from '../models/user.js';
import { availableVideo } from '../modules/analysis/analysis.service.js';
import { attemptPath, discardAttempt, renderMedia } from '../modules/shorts/shorts.media.js';
import { maxAttempts } from '../modules/shorts/shorts.service.js';

const queueName = 'clipforge-render';
const jobId = row => ['render', row._id, 'v1', row.delivery, row.attempt].join('-');

async function retire(scope, token, message) {
  return Short.updateOne({ ...scope, status: 'rendering', attemptToken: token },
    { $set: { status: 'approved', renderError: message.slice(0, 500) }, $inc: { attempt: 1 },
      $addToSet: { retiredTokens: token }, $unset: { attemptToken: 1 } });
}

async function cleanRetired(scope, token, paths) {
  await discardAttempt(scope, token, paths);
  await Short.updateOne({ userId: scope.userId, _id: scope._id }, { $pull: { retiredTokens: token } });
}

export async function processRender(job, { render = renderMedia, paths, signal } = {}) {
  const { shortId, userId, delivery, attempt } = job.data;
  if (![shortId,userId].every(mongoose.isObjectIdOrHexString) || !Number.isSafeInteger(delivery) ||
      delivery < 1 || !Number.isInteger(attempt) || attempt < 1 || attempt > maxAttempts) throw new Error('Invalid render delivery');
  const scope = { _id: shortId, userId, delivery, attempt };
  const token = randomUUID();
  const row = await Short.findOneAndUpdate({ ...scope, status: 'approved' },
    { $set: { status: 'rendering', attemptToken: token } }, { returnDocument: 'after' });
  if (!row) return;
  try {
    signal?.throwIfAborted();
    const video = await availableVideo({ userId, videoId: row.videoId });
    const edit = await Edit.findOne({ userId, _id: row.editId, shortId, version: 1 }).lean();
    if (edit?.edl?.videoId !== String(video._id) || edit.edl.momentId !== String(row.momentId) ||
        edit.edl.start !== row.sourceStart || edit.edl.end !== row.sourceEnd || edit.edl.layout !== row.layout) {
      throw new Error('Render Edit does not match the approved Short');
    }
    const destination = await attemptPath(scope, token, { ...paths, create: true });
    await render(video, edit.edl, destination, signal);
    signal?.throwIfAborted();
    // The attempt-specific file becomes visible only through this conditional write.
    const result = await Short.updateOne({ ...scope, status: 'rendering', attemptToken: token },
      { $set: { status: 'ready', renderPath: destination }, $unset: { renderError: 1 } });
    if (!result.matchedCount) throw new Error('Render ownership changed');
  } catch (error) {
    // An ambiguous ready write may actually have committed. Never unlink that file.
    await retire(scope, token, error.message);
    const current = await Short.findOne({ _id: shortId, userId }).select('status attemptToken').lean();
    if (current && current.attemptToken !== token) await cleanRetired(scope, token, paths);
    throw error;
  }
}

export async function dispatchRenders(queue) {
  for await (const { _id: userId } of User.find().select('_id').lean().cursor()) {
    const rows = Short.find({ userId, delivery: { $gt: 0 }, $or: [
      { status: { $in: ['approved','rendering'] }, attempt: { $lte: maxAttempts } },
      { 'retiredTokens.0': { $exists: true } },
    ] }).lean().cursor();
    for await (const row of rows) {
      for (const token of row.retiredTokens) {
        try { await cleanRetired(row, token); }
        catch (error) { console.error('Retired render cleanup failed:', error.message); }
      }
      if (!['approved','rendering'].includes(row.status) || row.attempt > maxAttempts) continue;
      const id = jobId(row);
      const state = await queue.getJobState(id);
      if (row.status === 'rendering') {
        if (['unknown','failed','completed'].includes(state)) {
          await retire({ _id: row._id, userId, delivery: row.delivery, attempt: row.attempt }, row.attemptToken,
            'Worker stopped before render completion was recorded');
        }
      } else if (state === 'failed' || state === 'completed') {
        // A delivery may fail before MongoDB acknowledges the attempt claim.
        await Short.updateOne({ _id: row._id, userId, status: 'approved', delivery: row.delivery, attempt: row.attempt },
          { $inc: { attempt: 1 }, $set: { renderError: 'Queue delivery ended before the render claim was recorded' } });
      } else if (state === 'unknown') {
        await queue.add('render-short', { shortId: String(row._id), userId: String(userId),
          delivery: row.delivery, attempt: row.attempt }, { jobId: id, removeOnComplete: 100, removeOnFail: 100 });
      }
    }
  }
}

export async function startRenderWorker() {
  const producer = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 5000 });
  const consumer = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  const queue = new Queue(queueName, { connection: producer });
  const shutdown = new AbortController();
  let worker, timer, polling;
  const close = async () => {
    clearInterval(timer);
    shutdown.abort();
    try { await polling; await worker?.close(); await queue.close(); }
    finally { consumer.disconnect(); producer.disconnect(); }
  };
  try {
    await queue.setGlobalConcurrency(1);
    worker = new Worker(queueName, (job, _token, signal) => processRender(job, {
      signal: signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
    }), { connection: consumer, concurrency: 1 });
    worker.on('error', error => console.error('Render worker:', error.message));
    await worker.waitUntilReady();
    const poll = () => {
      polling ??= dispatchRenders(queue).catch(error => console.error('Render dispatch:', error.message))
        .finally(() => { polling = undefined; });
    };
    poll();
    timer = setInterval(poll, 5000);
    return close;
  } catch (error) { await close(); throw error; }
}

