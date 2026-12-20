import { Queue } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { Video, VideoLease } from '../models/media.js';
import { Short } from '../models/shorts.js';
import { withSourceAdmission } from './sourceAdmission.js';

export const renderQueueName = 'clipforge-render';
export const renderMaxAttempts = 3;

export function renderQueuePrefix() {
  return process.env.CLIPFORGE_QUEUE_PREFIX || 'bull';
}

export function renderWorkerHeartbeatKey() {
  const prefix = process.env.CLIPFORGE_QUEUE_PREFIX;
  return prefix ? `${prefix}:clipforge:render-worker:alive` : 'clipforge:render-worker:alive';
}

export function renderCancelChannel() {
  const prefix = process.env.CLIPFORGE_QUEUE_PREFIX;
  return prefix ? `${prefix}:clipforge:render-cancel` : 'clipforge:render-cancel';
}

export const renderJobId = (row) => ['render', row._id, 'v1', row.delivery, row.attempt].join('-');

export async function addRenderDelivery(queue, row) {
  return withSourceAdmission(row.userId, [row.videoId], async () => {
    if (!await Short.exists({ userId: row.userId, _id: row._id, status: 'approved', delivery: row.delivery, attempt: row.attempt }) ||
        !await Video.exists({ userId: row.userId, _id: row.videoId, status: { $ne: 'deleting' } }) ||
        await VideoLease.exists({ userId: row.userId, videoId: row.videoId, kind: 'delete' })) return false;
    await queue.add('render-short', { shortId: String(row._id), userId: String(row.userId),
      delivery: row.delivery, attempt: row.attempt }, { jobId: renderJobId(row), removeOnComplete: 100, removeOnFail: 100 });
    return true;
  });
}

export function openRenderQueue({ connectTimeout = 1000, commandTimeout = 1500 } = {}) {
  const connection = new IORedis(env.redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout,
    commandTimeout,
    retryStrategy: () => null,
  });
  connection.unref?.();
  const queue = new Queue(renderQueueName, { connection, prefix: renderQueuePrefix() });
  const ignore = () => {};
  connection.on('error', ignore);
  queue.on('error', ignore);
  const ready = async () => {
    if (connection.status === 'ready') return;
    await new Promise((resolve, reject) => {
      const cleanup = () => {
        connection.off('ready', onReady);
        connection.off('error', onError);
        connection.off('end', onEnd);
      };
      const onReady = () => { cleanup(); resolve(); };
      const onError = (err) => { cleanup(); reject(err); };
      const onEnd = () => { cleanup(); reject(new Error('Redis connection closed')); };
      connection.on('ready', onReady);
      connection.on('error', onError);
      connection.on('end', onEnd);
    });
    await queue.waitUntilReady();
  };
  return {
    connection,
    queue,
    ready,
    close: async () => {
      try { await queue.close(); } catch { /* ignore close error */ }
      try { connection.disconnect(); } catch { /* ignore disconnect */ }
    },
  };
}

export async function markRenderWorkerAlive(redis, workerId, ttlSeconds = 15) {
  await redis.set(renderWorkerHeartbeatKey(), workerId, 'EX', ttlSeconds);
}

export async function clearRenderWorkerAlive(redis, workerId) {
  const script = 'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
  await redis.eval(script, 1, renderWorkerHeartbeatKey(), workerId);
}

export async function getRenderWorkerOnline() {
  const { connection, ready, close } = openRenderQueue({ connectTimeout: 800, commandTimeout: 1000 });
  try {
    await ready();
    return Boolean(await connection.get(renderWorkerHeartbeatKey()));
  } catch {
    return null;
  } finally {
    await close();
  }
}

export async function notifyRenderCancel({ shortId, userId, delivery, attempt, attemptToken } = {}) {
  const { connection, ready, close } = openRenderQueue({ connectTimeout: 800, commandTimeout: 1000 });
  try {
    await ready();
    await connection.publish(renderCancelChannel(), JSON.stringify({
      shortId: String(shortId),
      userId: String(userId),
      delivery,
      attempt,
      attemptToken: attemptToken ?? null,
    }));
    return true;
  } catch {
    return false;
  } finally {
    await close();
  }
}

export async function enqueueRenderJob(row) {
  if (!row?._id || !row?.userId || row.status !== 'approved' ||
      row.cancelRequestedDelivery === row.delivery ||
      !Number.isSafeInteger(row.delivery) || row.delivery < 1 ||
      !Number.isInteger(row.attempt) || row.attempt < 1 || row.attempt > renderMaxAttempts) {
    return false;
  }
  const { queue, ready, close } = openRenderQueue({ connectTimeout: 1000, commandTimeout: 1500 });
  try {
    await ready();
    const id = renderJobId(row);
    const state = await queue.getJobState(id);
    if (state !== 'unknown') return true;
    return await addRenderDelivery(queue, row);
  } catch (error) {
    console.warn('Render enqueue fallback to worker poll:', error?.message || error);
    return false;
  } finally {
    await close();
  }
}

export async function inspectRenderStates(userId, rows) {
  const states = new Map();
  if (!Array.isArray(rows) || !rows.length) return states;

  const activeRows = rows.filter((row) =>
    (['approved', 'rendering', 'cancelling'].includes(row.status)) && !((row.attempt ?? 1) > renderMaxAttempts));

  const leaseByVideoId = new Map();
  if (activeRows.length > 0) {
    const videoIds = [...new Set(activeRows.map((row) => row.videoId).filter(Boolean).map(String))];
    if (videoIds.length > 0) {
      const leases = await VideoLease.find({ userId, videoId: { $in: videoIds } })
        .select('videoId kind leaseUntil')
        .lean();
      for (const lease of leases) leaseByVideoId.set(String(lease.videoId), lease);
    }
  }

  let workerOnline = null;
  const queueStates = new Map();
  if (activeRows.length > 0) {
    const { connection, queue, ready, close } = openRenderQueue({ connectTimeout: 800, commandTimeout: 1200 });
    try {
      await ready();
      const [alive, jobStates] = await Promise.all([
        connection.get(renderWorkerHeartbeatKey()),
        Promise.all(activeRows.map(async (row) => [String(row._id), await queue.getJobState(renderJobId(row))])),
      ]);
      workerOnline = Boolean(alive);
      for (const [id, state] of jobStates) queueStates.set(id, state);
    } catch {
      workerOnline = null;
    } finally {
      await close();
    }
  }

  const now = new Date();
  for (const row of rows) {
    const id = String(row._id);
    const canRetry = row.status === 'approved' && (row.attempt ?? 1) > renderMaxAttempts;
    if (row.status === 'ready') {
      states.set(id, {
        stage: 'ready',
        stageLabel: 'Ready',
        percent: 100,
        percentAvailable: true,
        queueState: null,
        workerOnline: null,
        waitingReason: null,
      });
      continue;
    }
    if (row.status === 'failed' || canRetry) {
      states.set(id, {
        stage: 'failed',
        stageLabel: 'Failed',
        percent: null,
        percentAvailable: false,
        queueState: null,
        workerOnline: null,
        waitingReason: row.renderError || 'Render failed after maximum attempts',
      });
      continue;
    }

    const lease = leaseByVideoId.get(String(row.videoId));
    const queueState = queueStates.get(id) ?? null;

    if (row.status === 'cancelling') {
      const hasPercent = Number.isFinite(row.renderPercent);
      if (lease && lease.kind === 'render' && lease.leaseUntil <= now) {
        states.set(id, {
          stage: 'recovery_required',
          stageLabel: 'Recovery required',
          percent: hasPercent ? row.renderPercent : null,
          percentAvailable: hasPercent,
          queueState,
          workerOnline,
          waitingReason: 'Render lease expired during cancellation and needs recovery',
        });
      } else {
        states.set(id, {
          stage: 'cancelling',
          stageLabel: 'Cancelling export',
          percent: hasPercent ? row.renderPercent : null,
          percentAvailable: hasPercent,
          queueState,
          workerOnline,
          waitingReason: 'Stopping active render and cleaning up attempt artifacts',
        });
      }
      continue;
    }

    if (row.status === 'rendering') {
      const hasPercent = Number.isFinite(row.renderPercent);
      const hasActiveRenderLease = Boolean(lease && lease.kind === 'render' && lease.leaseUntil > now);
      if (lease && lease.kind === 'render' && lease.leaseUntil <= now) {
        states.set(id, {
          stage: 'recovery_required',
          stageLabel: 'Recovery required',
          percent: hasPercent ? row.renderPercent : 0,
          percentAvailable: hasPercent,
          queueState,
          workerOnline,
          waitingReason: 'Render lease expired before completion',
        });
      } else if (!hasActiveRenderLease && workerOnline === false && ['unknown', 'failed', 'completed'].includes(queueState)) {
        states.set(id, {
          stage: 'waiting_worker',
          stageLabel: 'Worker interrupted',
          percent: hasPercent ? row.renderPercent : 0,
          percentAvailable: hasPercent,
          queueState,
          workerOnline,
          waitingReason: 'No active render worker detected while rendering',
        });
      } else {
        states.set(id, {
          stage: 'rendering',
          stageLabel: 'Rendering',
          percent: hasPercent ? row.renderPercent : 0,
          percentAvailable: true,
          queueState,
          workerOnline,
          waitingReason: null,
        });
      }
      continue;
    }

    if (row.status === 'approved') {
      if (lease && lease.leaseUntil <= now) {
        states.set(id, {
          stage: 'recovery_required',
          stageLabel: 'Recovery required',
          percent: null,
          percentAvailable: false,
          queueState,
          workerOnline,
          waitingReason: 'Previous video lease expired and requires offline recovery',
        });
      } else if (lease) {
        const operation = lease.kind === 'delete' ? 'deletion' : lease.kind;
        states.set(id, {
          stage: 'waiting_resource',
          stageLabel: lease.kind === 'render' ? 'Waiting for render slot' : `Waiting for ${operation}`,
          percent: null,
          percentAvailable: false,
          queueState,
          workerOnline,
          waitingReason: lease.kind === 'render'
            ? 'Another render on this video holds the active video slot'
            : `Waiting for active video ${operation} to finish`,
        });
      } else if (workerOnline === false) {
        states.set(id, {
          stage: 'waiting_worker',
          stageLabel: 'Waiting for render worker',
          percent: null,
          percentAvailable: false,
          queueState,
          workerOnline,
          waitingReason: 'Render is accepted, but no render worker process is currently online',
        });
      } else if (['waiting', 'delayed', 'prioritized', 'active'].includes(queueState)) {
        states.set(id, {
          stage: 'queued',
          stageLabel: queueState === 'delayed' ? 'Retry scheduled' : 'Queued',
          percent: null,
          percentAvailable: false,
          queueState,
          workerOnline,
          waitingReason: queueState === 'delayed' ? 'Waiting for retry delay' : 'Queued for render worker',
        });
      } else {
        states.set(id, {
          stage: 'accepted',
          stageLabel: 'Accepted · awaiting dispatch',
          percent: null,
          percentAvailable: false,
          queueState,
          workerOnline,
          waitingReason: 'Accepted in database; awaiting queue dispatch',
        });
      }
      continue;
    }

    const isCancelledDraft = row.status === 'draft' && row.lastRenderOutcome === 'cancelled';
    states.set(id, {
      stage: isCancelledDraft ? 'cancelled' : (row.status || 'draft'),
      stageLabel: isCancelledDraft ? 'Export cancelled' : (row.status || 'draft'),
      percent: null,
      percentAvailable: false,
      queueState: null,
      workerOnline: null,
      waitingReason: null,
    });
  }

  return states;
}
