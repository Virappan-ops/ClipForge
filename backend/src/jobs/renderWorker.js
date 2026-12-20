import { ownedJob, withAccount } from '../services/accountLifecycle.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { DelayedError, Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { Asset, Edit, Short, assertShortIndexReady, migrateShortMomentIndex } from '../models/shorts.js';
import { Moment, Video, VideoDeletionJournal, VideoLease } from '../models/media.js';
import { withOrderedVideoLeases, withVideoLease } from './videoLease.js';
import { checkApprovedEdit } from '../modules/shorts/edl.js';
import { User } from '../models/user.js';
import { availableVideo } from '../modules/analysis/analysis.service.js';
import { attemptPath, discardAttempt, renderMedia } from '../modules/shorts/shorts.media.js';
import { shortEdl } from '../modules/shorts/edl.js';
import { maxAttempts } from '../modules/shorts/shorts.service.js';
import { captionsEnabled } from '../../../shared/edl/captions.mjs';
import { verifyEditCaptions } from '../modules/edits/editCaptions.js';
import { addRenderDelivery, clearRenderWorkerAlive, markRenderWorkerAlive, renderCancelChannel, renderJobId as jobId, renderQueueName as queueName, renderQueuePrefix } from './renderQueue.js';

const activeRenderControllers = new Map();

function abortMatchingRender({ shortId, userId, delivery, attempt, attemptToken } = {}) {
  if (!Number.isSafeInteger(delivery) || !Number.isSafeInteger(attempt) || typeof attemptToken !== 'string') return;
  for (const [key, entry] of activeRenderControllers.entries()) {
    if (String(entry.shortId) !== String(shortId) || String(entry.userId) !== String(userId)) continue;
    if (entry.delivery !== delivery || entry.attempt !== attempt || entry.attemptToken !== attemptToken) continue;
    entry.controller.abort(Object.assign(new Error('Export cancelled by user'), { code: 'RENDER_CANCELLED' }));
    activeRenderControllers.delete(key);
  }
}

export function requestActiveRenderCancel(target) {
  abortMatchingRender(target);
}

async function retire(scope, token, message) {
  return Short.updateOne({ ...scope, status: 'rendering', attemptToken: token },
    { $set: { status: 'approved', renderError: message.slice(0, 500) }, $inc: { attempt: 1 },
      $addToSet: { retiredTokens: token }, $unset: { attemptToken: 1, renderLeaseToken: 1, renderLeaseBindings: 1 } });
}

async function cleanRetired(scope, token, paths) {
  await discardAttempt(scope, token, paths);
  await Short.updateOne({ userId: scope.userId, _id: scope._id }, { $pull: { retiredTokens: token } });
}

export function recordRenderProgress(scope, token, percent) {
  return Short.updateOne({ _id: scope._id, userId: scope.userId, delivery: scope.delivery,
    attempt: scope.attempt, attemptToken: token, status: 'rendering' }, { $max: { renderPercent: percent } });
}

export const processRender = ownedJob('renderWorker', runJob);
async function runJob(job, { render = renderMedia, paths, signal, workerToken } = {}) {
  const { shortId, userId, delivery, attempt } = job.data;
  if (![shortId,userId].every(mongoose.isObjectIdOrHexString) || !Number.isSafeInteger(delivery) ||
      delivery < 1 || !Number.isInteger(attempt) || attempt < 1 || attempt > maxAttempts) throw new Error('Invalid render delivery');
  const scope = { _id: shortId, userId, delivery, attempt };
  await assertShortIndexReady();
  const token = randomUUID();
  const row = await Short.findOneAndUpdate(
    { ...scope, status: 'approved', cancelRequestedDelivery: { $ne: delivery } },
    { $set: { status: 'rendering', attemptToken: token, renderPercent: 0, renderLeaseBindingVersion: 1 } },
    { returnDocument: 'after' },
  ).select('+renderWatermark');
  if (!row) return;
  const cancelController = new AbortController();
  const activeKey = `${shortId}:${delivery}:${attempt}:${token}`;
  activeRenderControllers.set(activeKey, { shortId, userId, delivery, attempt, attemptToken: token, controller: cancelController });
  const cancelPoll = setInterval(() => {
    void Short.exists({ ...scope, attemptToken: token, status: 'cancelling' }).then((hit) => {
      if (hit) abortMatchingRender({ shortId, userId, delivery, attempt, attemptToken: token });
    }).catch(() => {});
  }, 400);
  cancelPoll.unref?.();
  try {
    const leaseVideoIds = [...new Set([String(row.videoId), ...(row.renderVideoIds ?? []).map(String)])];
    let enteredRender = false;
    const runWithLeases = () => withOrderedVideoLeases(userId, leaseVideoIds, 'render', async (verifyLease, leasedSignal, lease, leases) => {
      enteredRender = true;
      const renderSignal = leasedSignal
        ? AbortSignal.any([leasedSignal, cancelController.signal])
        : cancelController.signal;
      renderSignal.throwIfAborted();
      const bindings = leases.map(({ videoId, token }) => ({ videoId, token }));
      await verifyLease();
      const bound = await Short.updateOne(
        { ...scope, status: 'rendering', attemptToken: token },
        { $set: { renderLeaseToken: lease.token, renderLeaseBindings: bindings } },
      );
      if (bound.matchedCount !== 1) throw new Error('Render ownership changed');
      const video = await availableVideo({ userId, videoId: row.videoId });
      for (const extraVid of leaseVideoIds) {
        if (extraVid !== String(row.videoId)) {
          await availableVideo({ userId, videoId: extraVid });
        }
      }
      let edl;
      let duration;
      let captionWords;
      if (row.renderKind === 'brand') {
        if (!row.brandSnapshot?.template) throw new Error('Brand template snapshot unavailable');
        if (!Number.isFinite(row.duration) || row.duration <= 0) throw new Error('Invalid brand video render duration');
        const start = Number.isFinite(row.sourceStart) ? row.sourceStart : 0;
        const end = Number.isFinite(row.sourceEnd) ? row.sourceEnd : start + row.duration;
        duration = end - start;
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('Invalid brand video render duration');
        edl = shortEdl({
          videoId: video._id,
          momentId: row._id,
          start,
          end,
          layout: 'gameplay_full',
        }, end);
      } else {
        const edit = await Edit.findOne({ userId, _id: row.editId, shortId }).lean();
        const moment = row.momentId && await Moment.exists({ _id: row.momentId, userId, videoId: video._id });
        const audioIds = (edit?.edl?.assets ?? [])
          .filter(a => a.kind === 'audio' || a.kind === 'sfx')
          .map(a => /^audio:([0-9a-f]{24})$/.exec(a.path)?.[1])
          .filter(Boolean);
        const videoIds = (edit?.edl?.assets ?? [])
          .filter(a => a.kind === 'video')
          .map(a => /^video:([0-9a-f]{24})$/.exec(a.path)?.[1])
          .filter(Boolean);
        if (videoIds.some(id => !leaseVideoIds.includes(id))) throw new Error('Render source lease bindings incomplete');
        const [ownedAudioList, ownedVideoList] = await Promise.all([
          audioIds.length ? Asset.find({ userId, _id: { $in: audioIds }, status: { $ne: 'deleting' } }).lean() : [],
          videoIds.length ? Video.find({ userId, _id: { $in: videoIds }, status: { $ne: 'deleting' } }).lean() : [],
        ]);
        const ownedAudioAssets = new Map(ownedAudioList.map(a => [String(a._id), a]));
        const ownedVideoAssets = new Map(ownedVideoList.map(v => [String(v._id), v]));
        checkApprovedEdit(edit, row, video, moment, ownedAudioAssets, ownedVideoAssets);
        edl = edit.edl;
        duration = edl.duration;
        captionWords = captionsEnabled(edl) ? await verifyEditCaptions(userId, row.videoId, edl) : undefined;
      }
      const destination = await attemptPath(scope, token, { ...paths, create: true });
      let lastWrite = 0, pendingProgress;
      const onProgress = seconds => {
        if (pendingProgress || !row.renderRevision || !Number.isFinite(seconds) || Date.now() - lastWrite < 1000) return;
        lastWrite = Date.now();
        const percent = Math.min(99, Math.max(0, Math.floor(seconds * 100 / duration)));
        pendingProgress = recordRenderProgress(scope, token, percent).catch(error => console.error('Render progress:', error.message))
          .finally(()=>{ pendingProgress = undefined; });
      };
      try {
        await verifyLease();
        renderSignal.throwIfAborted();
        await render(video, edl, destination, renderSignal, {
          onProgress,
          captionWords,
          watermark: row.renderWatermark,
          brandSnapshot: row.brandSnapshot,
        });
      } catch (renderError) {
        if (cancelController.signal.aborted || await Short.exists({ _id: shortId, userId, status: 'cancelling', attemptToken: token })) {
          await discardAttempt(scope, token, paths).catch(() => {});
        }
        throw renderError;
      } finally { await pendingProgress; }
      renderSignal.throwIfAborted();
      await verifyLease();
      // Atomic CAS fenced by both attemptToken and active renderLeaseToken (cleared before any recovery releases lease).
      const result = await Short.updateOne(
        { ...scope, status: 'rendering', attemptToken: token, renderLeaseToken: lease.token, renderLeaseBindings: bindings },
        {
          $set: { status: 'ready', renderPercent: 100, renderPath: destination },
          $unset: { renderError: 1, renderLeaseToken: 1, renderLeaseBindings: 1, cancelRequestedDelivery: 1, cancelRequestedAt: 1, lastRenderOutcome: 1 },
        },
      );
      if (!result.matchedCount) throw new Error('Render ownership changed');
    }, signal);
    try {
      await runWithLeases();
    } catch (error) {
      if (!enteredRender && error?.code === 'DELETE_IN_PROGRESS' && workerToken &&
          !cancelController.signal.aborted && !signal?.aborted) {
        const now = new Date();
        const [deleting, leases] = await Promise.all([
          VideoDeletionJournal.exists({ userId, videoId: { $in: leaseVideoIds } }),
          VideoLease.find({ userId, videoId: { $in: leaseVideoIds } }).select('kind leaseUntil').lean(),
        ]);
        if (!deleting && leases.length && leases.every(l => l.kind === 'render' && l.leaseUntil > now)) {
          // No FFmpeg work or source binding was admitted. Restore this exact attempt,
          // then use BullMQ's lock-token checked durable transition. No attempt increment.
          const restored = await Short.updateOne({ ...scope, status: 'rendering', attemptToken: token,
            renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false },
            cancelRequestedDelivery: { $ne: delivery } }, {
            $set: { status: 'approved' }, $unset: { attemptToken: 1, renderPercent: 1 },
          });
          if (restored.matchedCount) {
            await job.moveToDelayed(Date.now() + 5000, workerToken);
            throw new DelayedError();
          }
        }
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof DelayedError) throw error;
    void withVideoLease;
    const currentState = await Short.findOne({ _id: shortId, userId }).select('status attemptToken delivery').lean();
    const isCancelled = currentState?.status === 'cancelling' || cancelController.signal.aborted;
    if (isCancelled && currentState?.status === 'cancelling' && currentState?.attemptToken === token) {
      await discardAttempt(scope, token, paths);
      const finalized = await Short.updateOne(
        { ...scope, attemptToken: token, status: 'cancelling', renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false } },
        {
          $set: { status: 'draft', lastRenderOutcome: 'cancelled' },
          $unset: {
            attemptToken: 1,
            cancelRequestedDelivery: 1,
            cancelRequestedAt: 1,
            renderRevision: 1,
            renderPercent: 1,
            renderError: 1,
          },
        },
      );
      if (finalized.matchedCount !== 1) throw error;
      return { cancelled: true };
    }
    // Note: withVideoLease's catch block handles renderLeaseToken when status === 'cancelling' -> 'draft' + retiredTokens; clean up any retired token now!
    if (isCancelled && currentState?.status === 'draft') {
      await cleanRetired(scope, token, paths);
      return { cancelled: true };
    }
    // An ambiguous ready write may actually have committed. Never unlink that file.
    await retire({ ...scope, renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false } }, token, error.message);
    const current = await Short.findOne({ _id: shortId, userId }).select('status attemptToken').lean();
    if (current && current.attemptToken !== token) await cleanRetired(scope, token, paths);
    throw error;
  } finally {
    clearInterval(cancelPoll);
    activeRenderControllers.delete(activeKey);
  }
}

export async function dispatchRenders(queue) {
  await assertShortIndexReady();
  for await (const { _id: userId } of User.find().select('_id').lean().cursor()) {
    try {
      await withAccount(userId,'dispatch', async () => {
        const rows = Short.find({ userId, delivery: { $gt: 0 }, $or: [
          { status: { $in: ['approved', 'rendering'] }, attempt: { $lte: maxAttempts } },
          { status: 'cancelling' },
          { 'retiredTokens.0': { $exists: true } },
        ] }).lean().cursor();
        for await (const row of rows) {
          for (const token of row.retiredTokens ?? []) {
            try { await cleanRetired(row, token); }
            catch (error) { console.error('Retired render cleanup failed:', error.message); }
          }
          if (row.status === 'cancelling') {
            const state = await queue.getJobState(jobId(row));
            if (state !== 'active' && !row.renderLeaseToken) {
              await Short.updateOne(
                { _id: row._id, userId, status: 'cancelling', delivery: row.delivery, attempt: row.attempt,
                  attemptToken: row.attemptToken ?? { $exists: false }, renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false } },
                {
                  $set: { status: 'draft', lastRenderOutcome: 'cancelled' },
                  $unset: {
                    attemptToken: 1,
                    cancelRequestedDelivery: 1,
                    cancelRequestedAt: 1,
                    renderRevision: 1,
                    renderPercent: 1,
                    renderError: 1,
                  },
                },
              );
            }
            continue;
          }
          if (!['approved','rendering'].includes(row.status) || row.attempt > maxAttempts) continue;
          const id = jobId(row);
          const state = await queue.getJobState(id);
          if (row.status === 'rendering') {
            if (['unknown','failed','completed'].includes(state)) {
              await retire({ _id: row._id, userId, delivery: row.delivery, attempt: row.attempt, renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false } }, row.attemptToken,
                'Worker stopped before render completion was recorded');
            }
          } else if (state === 'failed' || state === 'completed') {
            // A delivery may fail before MongoDB acknowledges the attempt claim.
            await Short.updateOne({ _id: row._id, userId, status: 'approved', delivery: row.delivery, attempt: row.attempt },
              { $inc: { attempt: 1 }, $set: { renderError: 'Queue delivery ended before the render claim was recorded' } });
          } else if (state === 'unknown') {
            await addRenderDelivery(queue, row);
          }
        }
      });
    } catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') throw error; }
  }
}

export async function startRenderWorker() {
  const producer = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 3000, commandTimeout: 5000 });
  const consumer = new IORedis(env.redisUrl, { maxRetriesPerRequest: null });
  const subscriber = new IORedis(env.redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 3000 });
  const prefix = renderQueuePrefix();
  const queue = new Queue(queueName, { connection: producer, prefix });
  const workerId = `${process.pid}-${randomUUID()}`;
  const shutdown = new AbortController();
  let worker, timer, polling;
  const close = async () => {
    clearInterval(timer);
    shutdown.abort();
    try {
      await polling;
      await worker?.close();
      await clearRenderWorkerAlive(producer, workerId).catch(() => {});
      await queue.close();
    }
    finally { subscriber.disconnect(); consumer.disconnect(); producer.disconnect(); }
  };
  try {
    await migrateShortMomentIndex();
    await queue.setGlobalConcurrency(1);
    subscriber.on('message', (_chan, payload) => {
      try { abortMatchingRender(JSON.parse(payload)); } catch { /* ignore */ }
    });
    await subscriber.subscribe(renderCancelChannel()).catch(() => {});
    worker = new Worker(queueName, (job, workerToken, signal) => processRender(job, {
      workerToken,
      signal: signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal,
    }), { connection: consumer, prefix, concurrency: 1 });
    worker.on('error', error => console.error('Render worker:', error.message));
    await worker.waitUntilReady();
    await markRenderWorkerAlive(producer, workerId).catch(() => {});
    const poll = () => {
      void markRenderWorkerAlive(producer, workerId).catch(() => {});
      polling ??= dispatchRenders(queue).catch(error => console.error('Render dispatch:', error.message))
        .finally(() => { polling = undefined; });
    };
    poll();
    timer = setInterval(poll, 5000);
    return close;
  } catch (error) { await close(); throw error; }
}

