import { randomUUID } from 'node:crypto';
import { VideoLease } from '../models/media.js';
import { HttpError } from '../utils/httpError.js';

export const videoLeaseTtlMs = 60_000;
export const videoLeaseHeartbeatMs = 15_000;

function conflict(active) {
  return new HttpError(409, active ? 'DELETE_IN_PROGRESS' : 'NEEDS_RECOVERY',
    active ? 'Video operation is in progress' : 'Video lease needs offline recovery');
}

function owned(lease) {
  return { _id: lease._id, userId: lease.userId, videoId: lease.videoId,
    kind: lease.kind, token: lease.token };
}

export async function claimVideoLease(userId, videoId, kind, ownerId = `${process.pid}-${randomUUID()}`) {
  if (!['ingest', 'delete', 'analyze'].includes(kind)) throw new Error('Invalid video lease kind');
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
  const result = await VideoLease.updateOne(owned(lease),
    { $set: { heartbeatAt: now, leaseUntil: new Date(now.getTime() + videoLeaseTtlMs) } });
  if (result.matchedCount !== 1) throw conflict(true);
}

export async function releaseVideoLease(lease) {
  const result = await VideoLease.deleteOne(owned(lease));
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
