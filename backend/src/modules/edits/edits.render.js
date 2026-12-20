import { randomUUID } from 'node:crypto';
import { Asset, Edit, Short, assertShortIndexReady } from '../../models/shorts.js';
import { Moment, Video, VideoDeletionJournal, VideoLease } from '../../models/media.js';
import { withOrderedVideoLeases } from '../../jobs/videoLease.js';
import { withSourceAdmission } from '../../jobs/sourceAdmission.js';
import { enqueueRenderJob, inspectRenderStates, notifyRenderCancel, openRenderQueue, renderJobId } from '../../jobs/renderQueue.js';
import { requestActiveRenderCancel } from '../../jobs/renderWorker.js';
import { HttpError } from '../../utils/httpError.js';
import { checkApprovedEdit } from '../shorts/edl.js';
import { maxAttempts } from '../shorts/shorts.service.js';
import { brandSnapshotForKit, watermarkSnapshot } from '../brand/brand.service.js';

function status(row, stageMeta = null) {
  const canRetry = row.status === 'approved' && row.attempt > maxAttempts;
  return {
    shortId: row._id,
    editId: row.editId,
    renderRevision: row.renderRevision ?? null,
    delivery: row.delivery,
    attempt: row.attempt,
    status: row.status,
    stage: stageMeta?.stage ?? null,
    stageLabel: stageMeta?.stageLabel ?? null,
    queueState: stageMeta?.queueState ?? null,
    workerOnline: stageMeta?.workerOnline ?? null,
    waitingReason: stageMeta?.waitingReason ?? null,
    percent: stageMeta ? stageMeta.percent : (row.renderPercent ?? null),
    percentAvailable: stageMeta ? Boolean(stageMeta.percentAvailable) : (row.status === 'rendering' || row.status === 'ready'),
    error: row.renderError ?? null,
    canRetry,
  };
}

async function owned(userId, editId) {
  const row = await Short.findOne({ userId, editId }).lean();
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Edit unavailable');
  return row;
}

export async function renderStatus(userId, editId) {
  const row = await owned(userId, editId);
  const states = await inspectRenderStates(userId, [row]);
  return status(row, states.get(String(row._id)));
}

function acceptedOrConflict(row, revision) {
  if (row.renderRevision === revision && row.delivery > 0) return status(row);
  if (row.exportStartToken) throw new HttpError(409, 'EXPORT_START_IN_PROGRESS', 'Export start is unresolved');
  if (row.editSave) throw new HttpError(409, 'EDIT_SAVE_PENDING', 'Finish the draft save first');
  if (['approved', 'rendering', 'cancelling'].includes(row.status)) {
    throw new HttpError(409, 'RENDER_IN_PROGRESS', 'A different render delivery is already active');
  }
  if (row.status !== 'draft') throw new HttpError(409, 'EDIT_LOCKED', 'Short is '+row.status);
  if (row.editRevision == null) throw new HttpError(409, 'SAVE_REQUIRED', 'Save this draft once before exporting');
  throw new HttpError(409, 'REVISION_CHANGED', 'Review the saved revision');
}

export async function startExport(userId, editId, revision, generationOwner = undefined) {
  await assertShortIndexReady();
  const token = randomUUID();
  const scope = { userId, editId, editRevision: revision, status: 'draft', editSave: { $exists: false }, ...(generationOwner ?? {}) };
  const row = await Short.findOneAndUpdate({ ...scope, exportStartToken: { $exists: false },
    renderRevision: { $ne: revision } }, { $set: { exportStartToken: token } }, { returnDocument: 'after' }).lean();
  if (!row) {
    const current = await owned(userId, editId);
    if (generationOwner && (String(current.generationBatchId) !== String(generationOwner.generationBatchId) || current.generationExecutorToken !== generationOwner.generationExecutorToken)) {
      throw new HttpError(409, 'BATCH_EXECUTOR_CHANGED', 'Generation ownership changed');
    }
    return acceptedOrConflict(current, revision);
  }
  const held = { ...scope, _id: row._id, delivery: row.delivery, exportStartToken: token };
  const edit = await Edit.findOne({ _id: editId, shortId: row._id, userId }).lean();
  const moment = row.momentId && await Moment.exists({ _id: row.momentId, videoId: row.videoId, userId });
  const videoIdsFromEdl = (edit?.edl?.assets ?? [])
    .filter(a => a.kind === 'video')
    .map(a => /^video:([0-9a-f]{24})$/.exec(a.path)?.[1])
    .filter(Boolean);
  const allVideoIds = [...new Set([String(row.videoId), ...videoIdsFromEdl])];
  const audioIds = (edit?.edl?.assets ?? [])
    .filter(a => a.kind === 'audio' || a.kind === 'sfx')
    .map(a => /^audio:([0-9a-f]{24})$/.exec(a.path)?.[1])
    .filter(Boolean);

  const verifyQueuedAdmissionSafe = async () => {
    const now = new Date();
    const [journals, blockingLeases] = await Promise.all([
      VideoDeletionJournal.exists({ userId, videoId: { $in: allVideoIds } }),
      VideoLease.find({ userId, videoId: { $in: allVideoIds } }).select('kind leaseUntil').lean(),
    ]);
    if (journals) throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Referenced video deletion is in progress');
    for (const lease of blockingLeases) {
      if (lease.leaseUntil <= now) throw new HttpError(409, 'NEEDS_RECOVERY', 'Video lease needs offline recovery');
      if (lease.kind !== 'render') throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Video operation is in progress');
    }
  };

  let accepted;
  try {
    const runAdmission = (verifyLease) => (async () => {
      const [ownedAudioList, ownedVideoList, deletingJournals] = await Promise.all([
        audioIds.length ? Asset.find({ userId, _id: { $in: audioIds }, status: { $ne: 'deleting' } }).lean() : [],
        Video.find({ userId, _id: { $in: allVideoIds }, status: { $ne: 'deleting' } }).lean(),
        VideoDeletionJournal.exists({ userId, videoId: { $in: allVideoIds } }),
      ]);
      if (deletingJournals) throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Referenced video deletion is in progress');
      const ownedAudioAssets = new Map(ownedAudioList.map(a => [String(a._id), a]));
      const ownedVideoAssets = new Map(ownedVideoList.map(v => [String(v._id), v]));
      if (edit?.version !== revision) throw new HttpError(409, 'REVISION_CHANGED', 'Review the saved revision');
      try {
        checkApprovedEdit(
          edit,
          { ...row, renderRevision: revision },
          { _id: row.videoId },
          moment,
          ownedAudioAssets,
          ownedVideoAssets,
        );
      } catch (error) {
        throw new HttpError(422, 'UNSUPPORTED_EDL', error.message);
      }
      let renderWatermark;
      let brandSnapshot;
      let brandKitId = edit.edl.brandKitId ?? edit.edl.watermarkKitId ?? null;
      if (edit.edl.watermarkKitId) {
        renderWatermark = await watermarkSnapshot(userId, edit.edl.watermarkKitId);
      }
      if (edit.edl.brandKitId) {
        const snapped = await brandSnapshotForKit(userId, edit.edl.brandKitId);
        brandSnapshot = snapped.brandSnapshot;
        brandKitId = edit.edl.brandKitId;
      }
      await verifyLease();
      const updated = await Short.findOneAndUpdate(held, {
        $set: { renderRevision: revision, renderPercent: 0, status: 'approved', attempt: 1,
          renderVideoIds: allVideoIds,
          ...(renderWatermark && { renderWatermark }),
          ...(brandSnapshot && { brandSnapshot }),
          ...(brandKitId && { brandKitId }) },
        $inc: { delivery: 1 }, $unset: { exportStartToken: 1, renderError: 1, lastRenderOutcome: 1,
          cancelRequestedDelivery: 1, cancelRequestedAt: 1,
          ...(!renderWatermark && { renderWatermark: 1 }),
          ...(!brandSnapshot && { brandSnapshot: 1 }),
          ...(!brandKitId && { brandKitId: 1 }) },
      }, { returnDocument: 'after' }).lean();
      if (!updated) return null;
      return updated;
    })();
    try {
      accepted = await withOrderedVideoLeases(userId, allVideoIds, 'render', (verifyLease) => runAdmission(verifyLease));
    } catch (leaseError) {
      // Allow queuing additional Shorts from the same source video while a render worker holds its render lease.
      if (leaseError?.code !== 'DELETE_IN_PROGRESS') throw leaseError;
      await verifyQueuedAdmissionSafe();
      accepted = await withSourceAdmission(userId, allVideoIds, async () => {
        await verifyQueuedAdmissionSafe();
        return runAdmission(verifyQueuedAdmissionSafe);
      });
    }
  } catch (error) {
    await Short.updateOne(held, { $unset: { exportStartToken: 1 } });
    throw error;
  }
  if (!accepted) return acceptedOrConflict(await owned(userId, editId), revision);
  await enqueueRenderJob(accepted);
  const states = await inspectRenderStates(userId, [accepted]);
  return status(accepted, states.get(String(accepted._id)));
}

async function tryFinalizeQueuedCancellation(userId, row) {
  const leasedIds = [...new Set([String(row.videoId), ...(row.renderVideoIds ?? []).map(String)])];
  const lease = await VideoLease.findOne({ userId, videoId: { $in: leasedIds }, kind: 'render' }).lean();
  if (lease) return null;
  let jobActive = false;
  const { queue, ready, close } = openRenderQueue({ connectTimeout: 800, commandTimeout: 1200 });
  try {
    await ready();
    const id = renderJobId(row);
    const jobState = await queue.getJobState(id);
    if (jobState === 'active') {
      jobActive = true;
    } else if (jobState !== 'unknown') {
      const job = await queue.getJob(id);
      await job?.remove().catch(() => {});
    }
  } catch {
    return null;
  } finally {
    await close();
  }
  if (jobActive || row.attemptToken) return null;
  return Short.findOneAndUpdate(
    {
      _id: row._id,
      userId,
      delivery: row.delivery,
      status: 'cancelling',
      attemptToken: { $exists: false },
      renderLeaseToken: { $exists: false }, 'renderLeaseBindings.0': { $exists: false },
    },
    {
      $set: { status: 'draft', lastRenderOutcome: 'cancelled' },
      $unset: {
        cancelRequestedDelivery: 1,
        cancelRequestedAt: 1,
        renderRevision: 1,
        renderPercent: 1,
        renderError: 1,
      },
    },
    { returnDocument: 'after' },
  ).lean();
}

export async function cancelExport(userId, editId, delivery) {
  await assertShortIndexReady();
  const initial = await owned(userId, editId);
  if (initial.delivery !== delivery) throw new HttpError(409, 'STALE_DELIVERY', 'Export delivery has changed');
  const videoScopeIds = [...new Set([String(initial.videoId), ...(initial.renderVideoIds ?? []).map(String)])];
  if (await VideoDeletionJournal.exists({ userId, videoId: { $in: videoScopeIds } })) {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Video deletion is in progress');
  }
  if (initial.status === 'ready' || initial.status === 'draft' || initial.status === 'rejected') {
    const states = await inspectRenderStates(userId, [initial]);
    return status(initial, states.get(String(initial._id)));
  }
  if (initial.exportStartToken) {
    throw new HttpError(409, 'EXPORT_START_IN_PROGRESS', 'Export start is unresolved');
  }
  if (!Number.isSafeInteger(initial.renderRevision)) {
    throw new HttpError(409, 'NOT_EDITOR_EXPORT', 'This delivery was started outside the editor');
  }

  let row = initial;
  if (row.status !== 'cancelling') {
    const claimed = await Short.findOneAndUpdate(
      {
        _id: row._id,
        userId,
        editId,
        delivery: row.delivery,
        status: { $in: ['approved', 'rendering'] },
        exportStartToken: { $exists: false },
      },
      { $set: { status: 'cancelling', cancelRequestedDelivery: row.delivery, cancelRequestedAt: new Date() } },
      { returnDocument: 'after' },
    ).lean();
    if (!claimed) {
      const current = await owned(userId, editId);
      const states = await inspectRenderStates(userId, [current]);
      return status(current, states.get(String(current._id)));
    }
    row = claimed;
  }

  requestActiveRenderCancel({
    shortId: row._id,
    userId,
    delivery: row.delivery,
    attempt: row.attempt,
    attemptToken: row.attemptToken,
  });
  await notifyRenderCancel({
    shortId: row._id,
    userId,
    delivery: row.delivery,
    attempt: row.attempt,
    attemptToken: row.attemptToken,
  });

  if (!row.attemptToken) {
    const finalized = await tryFinalizeQueuedCancellation(userId, row);
    if (finalized) row = finalized;
  }

  const states = await inspectRenderStates(userId, [row]);
  return status(row, states.get(String(row._id)));
}
