import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rmdir } from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import { Edit, GenerationBatch, Short } from '../../models/shorts.js';
import { Post } from '../../models/social.js';
import { VideoLease } from '../../models/media.js';
import { withAccount } from '../../services/accountLifecycle.js';
import { claimVideoLease, heartbeatVideoLease, releaseVideoLease } from '../../jobs/videoLease.js';
import { openRenderQueue } from '../../jobs/renderQueue.js';
import { mediaRoot } from '../videos/videos.storage.js';
import { discardAttempt } from './shorts.media.js';
import { HttpError } from '../../utils/httpError.js';

const durable = { writeConcern: { w: 'majority', j: true } };
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const busy = () => new HttpError(409, 'SHORT_IN_USE', 'Wait for rendering, saving or publishing to finish; unresolved work requires recovery.');
const missing = () => new HttpError(404, 'NOT_FOUND', 'Short unavailable');
const ambiguous = error => /^Mongo/.test(error?.name ?? '') || Boolean(error?.writeConcernError);
const blockedPost = (userId, shortId) => Post.exists({ userId, shortId, $or: [
  { status: { $nin: ['published', 'private_review', 'cancelled', 'failed', 'draft'] } },
  { claim: { $type: 'string' } }, { sessionStarting: true },
] });

async function tokensFor(short) {
  const directory = path.join(path.resolve(mediaRoot, '..', 'renders'), String(short.userId), String(short._id));
  // Inspect each directory component independently; never follow redirected parents.
  let target = path.dirname(path.dirname(path.dirname(directory)));
  for (const part of ['renders', String(short.userId), String(short._id)]) {
    target = path.join(target, part);
    try {
      if (path.relative(target, await realpath(target)) || !(await lstat(target)).isDirectory()) throw new Error('Unsafe Short directory');
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  const tokens = new Set();
  for (const name of await readdir(directory)) {
    const match = /^(.+)\.mp4(?:\.captions)?$/.exec(name);
    if (!match || !uuid.test(match[1])) throw new Error('Unrecognized Short artifact; offline review required');
    tokens.add(match[1]);
  }
  return [...tokens];
}

async function clearRenderDeliveries(short, verify) {
  // Fence the Short before inspecting Redis; future dispatch/claims require approved.
  const { queue, ready, close } = openRenderQueue();
  try {
    await ready();
    const jobs = await queue.getJobs(['wait', 'delayed', 'prioritized', 'active', 'completed', 'failed', 'waiting-children']);
    for (const job of jobs) {
      if (String(job.data.shortId) !== String(short._id)) continue;
      if (job.data.userId !== String(short.userId)) throw new Error('Render delivery owner mismatch');
      await verify();
      await job.remove(); // Active lock refuses removal, preserving recovery evidence.
      if (await queue.getJob(job.id)) throw new Error('Render delivery cleanup not confirmed');
    }
  } finally { await close(); }
}

export async function deleteShortForUser(userId, shortId, { removeAttempt = discardAttempt } = {}) {
  if (!mongoose.isObjectIdOrHexString(shortId)) throw missing();
  return withAccount(userId, 'short-delete', async () => {
    const key = { userId, _id: shortId };
    let short = await Short.findOne(key).lean();
    if (!short) throw missing();
    if (short.status === 'deleted') return;
    const lease = await claimVideoLease(userId, short.videoId, 'delete');
    const heartbeat = heartbeatVideoLease(lease);
    const token = randomUUID();
    let ownsCleanup = false;
    const owned = () => ({ ...key, status: 'deleting', 'deletion.cleanupToken': token });
    const verify = async () => {
      await heartbeat.verify();
      if (!await Short.exists(owned())) throw busy();
    };
    try {
      await heartbeat.verify();
      if (short.status !== 'deleting') {
        if (!['draft', 'ready', 'rejected'].includes(short.status) || short.editSave || short.exportStartToken || short.admissionLeaseToken ||
            short.renderLeaseToken || short.renderLeaseBindings?.length || short.publishingClaims?.length) throw busy();
        if (short.generationBatchId && await GenerationBatch.exists({ userId, _id: short.generationBatchId, status: 'running' })) throw busy();
        if (await blockedPost(userId, shortId)) throw busy();
        const tokens = await tokensFor(short);
        if (short.renderPath) {
          // A missing known output is recoverable; arbitrary paths are never trusted.
          const expected = path.join(path.resolve(mediaRoot, '..', 'renders'), String(userId), String(shortId), `${short.attemptToken}.mp4`);
          if (short.renderPath !== expected || !uuid.test(short.attemptToken)) throw new Error('Unsafe Short output identity');
        }
        short = await Short.findOneAndUpdate({ ...key, status: short.status, updatedAt: short.updatedAt,
          editSave: { $exists: false }, exportStartToken: { $exists: false }, 'publishingClaims.0': { $exists: false } },
        { $set: { status: 'deleting', deletion: { tokens, previousStatus: short.status, cleanupToken: token, startedAt: new Date() } } },
        { returnDocument: 'after', ...durable }).lean();
      } else {
        short = await Short.findOneAndUpdate({ ...key, status: 'deleting', 'deletion.cleanupToken': { $exists: false } },
          { $set: { 'deletion.cleanupToken': token } }, { returnDocument: 'after', ...durable }).lean();
      }
      if (!short) throw busy();
      ownsCleanup = true;
      // Admission is now closed, including concurrent publication creation/retry.
      if (await blockedPost(userId, shortId)) {
        // No cleanup occurred: restore only this exact claim to the original status.
        if (!['draft', 'ready', 'rejected'].includes(short.deletion.previousStatus)) throw busy();
        await Short.updateOne(owned(), { $set: { status: short.deletion.previousStatus }, $unset: { deletion: 1 } }, durable);
        ownsCleanup = false;
        throw busy();
      }
      await clearRenderDeliveries(short, verify);
      for (const attempt of short.deletion.tokens) {
        if (!uuid.test(attempt)) throw new Error('Invalid deletion manifest token');
        await verify();
        await removeAttempt(short, attempt);
      }
      // Edits have a required immutable shortId; preserve anything linked elsewhere.
      for (const edit of await Edit.find({ userId, shortId }).select('_id').lean()) {
        if (await Short.exists({ _id: { $ne: shortId }, editId: edit._id })) continue;
        await verify();
        await Edit.deleteOne({ userId, _id: edit._id, shortId });
      }
      await verify();
      const directory = path.join(path.resolve(mediaRoot, '..', 'renders'), String(userId), String(shortId));
      try { await rmdir(directory); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const result = await Short.updateOne(owned(), {
        $set: { status: 'deleted', 'deletion.completedAt': new Date() },
        $unset: { 'deletion.cleanupToken': 1, renderPath: 1, thumbPath: 1, editId: 1,
          attemptToken: 1, retiredTokens: 1, renderWatermark: 1, brandSnapshot: 1,
          title: 1, description: 1, hashtags: 1, metadataProvenance: 1, perceptualHash: 1 },
      }, durable);
      if (!result.matchedCount) throw busy();
    } catch (error) {
      if (ownsCleanup && !ambiguous(error)) {
        await Short.updateOne(owned(), { $unset: { 'deletion.cleanupToken': 1 } }, durable);
      }
      throw error;
    } finally {
      await heartbeat.stop();
      await releaseVideoLease(lease);
    }
  });
}

// No age-only takeover. Stop all API/worker executors before exact-token recovery.
export async function recoverShortDeletion({ userId, shortId, expectedToken, confirmExecutorsStopped }) {
  if (confirmExecutorsStopped !== true || !expectedToken) throw busy();
  const row = await Short.findOne({ userId, _id: shortId, status: 'deleting', 'deletion.cleanupToken': expectedToken }).lean();
  if (!row || await VideoLease.exists({ userId, videoId: row.videoId })) throw busy();
  const result = await Short.updateOne({ userId, _id: shortId, status: 'deleting', 'deletion.cleanupToken': expectedToken },
    { $unset: { 'deletion.cleanupToken': 1 } }, durable);
  if (!result.matchedCount) throw busy();
}
