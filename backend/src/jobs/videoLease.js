import { randomUUID } from 'node:crypto';
import { VideoLease } from '../models/media.js';
import { Short } from '../models/shorts.js';
import { HttpError } from '../utils/httpError.js';
import { withSourceAdmission } from './sourceAdmission.js';

export const videoLeaseTtlMs = 60_000;
export const videoLeaseHeartbeatMs = 15_000;

function conflict(active) {
  return new HttpError(409, active ? 'DELETE_IN_PROGRESS' : 'NEEDS_RECOVERY',
    active ? 'Video operation is in progress' : 'Video lease needs offline recovery');
}

function owned(lease) {
  return { _id: lease._id, userId: lease.userId, videoId: lease.videoId,
    kind: lease.kind, ownerId: lease.ownerId, token: lease.token };
}

function ownedActive(lease, now = new Date()) {
  return { ...owned(lease), leaseUntil: { $gt: now } };
}

export async function claimVideoLease(userId, videoId, kind, ownerId = `${process.pid}-${randomUUID()}`) {
  if (kind === 'delete') return withSourceAdmission(userId, [videoId],
    () => insertVideoLease(userId, videoId, kind, ownerId));
  return insertVideoLease(userId, videoId, kind, ownerId);
}

async function insertVideoLease(userId, videoId, kind, ownerId) {
  if (!['ingest', 'delete', 'analyze', 'render'].includes(kind)) throw new Error('Invalid video lease kind');
  await VideoLease.collection.createIndex({ userId: 1, videoId: 1 }, { unique: true });
  const now = new Date();
  try {
    return await VideoLease.create({ userId, videoId, kind, ownerId, token: randomUUID(),
      heartbeatAt: now, leaseUntil: new Date(now.getTime() + videoLeaseTtlMs) });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await VideoLease.findOne({ userId, videoId }).lean();
    if (!existing) throw conflict(true);
    throw conflict(existing.leaseUntil > new Date());
  }
}

export async function renewVideoLease(lease) {
  const now = new Date();
  const result = await VideoLease.updateOne(ownedActive(lease, now),
    { $set: { heartbeatAt: now, leaseUntil: new Date(now.getTime() + videoLeaseTtlMs) } });
  if (result.matchedCount !== 1) {
    const existing = await VideoLease.findOne({ userId: lease.userId, videoId: lease.videoId }).lean();
    const replacedOrActiveOther = Boolean(existing && existing.token !== lease.token && existing.leaseUntil > now);
    throw conflict(replacedOrActiveOther);
  }
}

function renderBinding(videoId, token) {
  return { $or: [
    { renderLeaseBindings: { $elemMatch: { videoId, token } } },
    { renderLeaseToken: token },
  ] };
}

async function guardLegacyRender(lease) {
  if (lease.kind !== 'render') return;
  // Legacy multi-source attempts cannot prove which secondary token protected them.
  const unresolved = await Short.exists({ userId: lease.userId,
    renderVideoIds: lease.videoId, status: { $in: ['rendering', 'cancelling'] },
    'renderLeaseBindings.0': { $exists: false },
    renderLeaseBindingVersion: { $ne: 1 },
    renderLeaseToken: { $ne: lease.token },
  });
  if (unresolved) throw conflict(false);
}

async function verifyRenderCleanup({ userId, videoId, token, kind }) {
  if (kind !== 'render') return;
  await guardLegacyRender({ userId, videoId, token, kind });
  const bound = await Short.exists({
    userId,
    $and: [
      { $or: [{ videoId }, { renderVideoIds: videoId }] },
      { $or: [
        { status: 'admitting', admissionLeaseToken: token },
        { status: { $in: ['rendering', 'cancelling'] }, ...renderBinding(videoId, token) },
      ] },
    ],
  });
  if (bound) throw conflict(false);
}

async function fenceRenderWork({ userId, videoId, token }, message) {
  // Fence only work still owned by this token; ready and successor attempts must survive.
  await Short.deleteMany({
    userId,
    $or: [{ videoId }, { renderVideoIds: videoId }],
    status: 'admitting',
    admissionLeaseToken: token,
  });
  const staleRendering = await Short.find({
    userId,
    $and: [{ $or: [{ videoId }, { renderVideoIds: videoId }] }, renderBinding(videoId, token)],
    status: { $in: ['rendering', 'cancelling'] },
  }).select('_id status attemptToken delivery attempt renderLeaseToken').lean();
  for (const row of staleRendering) {
    if (row.status === 'cancelling') {
      await Short.updateOne(
        { _id: row._id, userId, status: 'cancelling', delivery: row.delivery, attempt: row.attempt, attemptToken: row.attemptToken, renderLeaseToken: row.renderLeaseToken, ...renderBinding(videoId, token) },
        {
          $set: { status: 'draft', lastRenderOutcome: 'cancelled' },
          ...(row.attemptToken ? { $addToSet: { retiredTokens: row.attemptToken } } : {}),
          $unset: {
            attemptToken: 1,
            renderLeaseToken: 1,
            renderLeaseBindings: 1,
            cancelRequestedDelivery: 1,
            cancelRequestedAt: 1,
            renderRevision: 1,
            renderPercent: 1,
            renderError: 1,
          },
        },
      );
      continue;
    }
    await Short.updateOne(
      { _id: row._id, userId, status: 'rendering', delivery: row.delivery, attempt: row.attempt, attemptToken: row.attemptToken, renderLeaseToken: row.renderLeaseToken, ...renderBinding(videoId, token) },
      {
        $set: { status: 'approved', renderError: message },
        $inc: { attempt: 1 },
        ...(row.attemptToken ? { $addToSet: { retiredTokens: row.attemptToken } } : {}),
        $unset: { attemptToken: 1, renderLeaseToken: 1, renderLeaseBindings: 1 },
      },
    );
  }
}

export async function recoverStaleVideoLease({
  userId,
  videoId,
  expectedToken,
  confirmExecutorsStopped = false,
} = {}) {
  if (confirmExecutorsStopped !== true) {
    throw new HttpError(409, 'NEEDS_RECOVERY', 'Confirm prior executors stopped before recovering video lease');
  }
  if (typeof expectedToken !== 'string' || !expectedToken) {
    throw new HttpError(400, 'INVALID_INPUT', 'Expected lease token is required for recovery');
  }
  const now = new Date();
  const stale = await VideoLease.findOne({
    userId,
    videoId,
    token: expectedToken,
    leaseUntil: { $lte: now },
  }).lean();
  if (!stale) {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'No matching expired video lease found for recovery');
  }
  await guardLegacyRender(stale);
  await fenceRenderWork(stale, 'Render lease expired before completion');
  await verifyRenderCleanup(stale);
  const removed = await VideoLease.findOneAndDelete({
    _id: stale._id,
    userId,
    videoId,
    token: expectedToken,
    leaseUntil: { $lte: new Date() },
  });
  if (!removed) throw conflict(true);
  return removed;
}

export async function releaseVideoLease(lease) {
  await verifyRenderCleanup(lease);
  const result = await VideoLease.deleteOne(owned(lease));
  if (lease.kind === 'render' && result.deletedCount !== 1) throw conflict(false);
  return result.deletedCount === 1;
}

export function heartbeatVideoLease(lease, onFailure) {
  let active = true;
  let failure;
  let task = Promise.resolve();
  const timer = setInterval(() => {
    if (!active || failure) return;
    task = task.then(() => renewVideoLease(lease)).catch((error) => {
      failure = error;
      onFailure?.(error);
    });
  }, videoLeaseHeartbeatMs);
  timer.unref();
  return {
    verify: async () => {
      if (failure) throw failure;
      await renewVideoLease(lease);
    },
    stop: async () => {
      active = false;
      clearInterval(timer);
      await task;
    },
  };
}

export async function withVideoLease(userId, videoId, kind, work, workerSignal) {
  const lease = await claimVideoLease(userId, videoId, kind);
  const controller = new AbortController();
  const signal = workerSignal ? AbortSignal.any([controller.signal, workerSignal]) : controller.signal;
  const heartbeat = heartbeatVideoLease(lease, (error) => controller.abort(error));
  try {
    let result;
    try {
      signal.throwIfAborted();
      result = await work(async () => {
        await heartbeat.verify();
        signal.throwIfAborted();
      }, signal, lease);
    } catch (error) {
      if (kind === 'render') await fenceRenderWork(lease, String(error.message).slice(0, 500));
      await releaseVideoLease(lease);
      throw error;
    }
    await releaseVideoLease(lease);
    return result;
  } finally {
    await heartbeat.stop();
  }
}

/**
 * Acquires render/operation leases across multiple videos in strict sorted order to prevent deadlocks.
 */
export async function withOrderedVideoLeases(userId, videoIds, kind, work, workerSignal) {
  const orderedIds = [...new Set((videoIds ?? []).map((id) => String(id)).filter(Boolean))].sort();
  if (orderedIds.length === 0) throw new Error('At least one videoId is required for lease acquisition');
  if (orderedIds.length === 1) {
    return withVideoLease(userId, orderedIds[0], kind, (verify, sig, lease) => work(verify, sig, lease, [lease]), workerSignal);
  }

  const leases = [];
  const heartbeats = [];
  let acquisitionComplete = false;
  const controller = new AbortController();
  const signal = workerSignal ? AbortSignal.any([controller.signal, workerSignal]) : controller.signal;

  const stopAllHeartbeats = async () => {
    for (const hb of heartbeats.slice().reverse()) {
      await hb.stop().catch(() => {});
    }
  };

  try {
    for (const vid of orderedIds) {
      const lease = await claimVideoLease(userId, vid, kind);
      leases.push(lease);
      heartbeats.push(heartbeatVideoLease(lease, (error) => controller.abort(error)));
    }
    acquisitionComplete = true;
    let result;
    try {
      signal.throwIfAborted();
      result = await work(
        async () => {
          for (const hb of heartbeats) await hb.verify();
          signal.throwIfAborted();
        },
        signal,
        leases[0],
        leases,
      );
    } catch (error) {
      for (const lease of leases.slice().reverse()) {
        if (kind === 'render') await fenceRenderWork(lease, String(error.message).slice(0, 500));
      }
      for (const lease of leases.slice().reverse()) {
        await releaseVideoLease(lease);
      }
      throw error;
    }
    for (const lease of leases.slice().reverse()) {
      await releaseVideoLease(lease);
    }
    return result;
  } catch (error) {
    if (acquisitionComplete) {
      throw error;
    }
    for (const lease of leases.slice().reverse()) {
      await releaseVideoLease(lease).catch(() => {});
    }
    throw error;
  } finally {
    await stopAllHeartbeats();
  }
}
