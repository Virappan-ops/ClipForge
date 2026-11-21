import { randomUUID } from 'node:crypto';
import { Edit, Short } from '../../models/shorts.js';
import { Moment } from '../../models/media.js';
import { HttpError } from '../../utils/httpError.js';
import { checkApprovedEdit } from '../shorts/edl.js';
import { maxAttempts } from '../shorts/shorts.service.js';
import { watermarkSnapshot } from '../brand/brand.service.js';

function status(row) {
  return { shortId: row._id, editId: row.editId, renderRevision: row.renderRevision ?? null,
    delivery: row.delivery, attempt: row.attempt, status: row.status, percent: row.renderPercent ?? null,
    error: row.renderError ?? null, canRetry: row.status === 'approved' && row.attempt > maxAttempts };
}

async function owned(userId, editId) {
  const row = await Short.findOne({ userId, editId }).lean();
  if (!row) throw new HttpError(404, 'NOT_FOUND', 'Edit unavailable');
  return row;
}

export async function renderStatus(userId, editId) {
  return status(await owned(userId, editId));
}

function acceptedOrConflict(row, revision) {
  if (row.renderRevision === revision && row.delivery > 0) return status(row);
  if (row.exportStartToken) throw new HttpError(409, 'EXPORT_START_IN_PROGRESS', 'Export start is unresolved');
  if (row.editSave) throw new HttpError(409, 'EDIT_SAVE_PENDING', 'Finish the draft save first');
  if (['approved','rendering'].includes(row.status)) {
    throw new HttpError(409, 'RENDER_IN_PROGRESS', 'A different render delivery is already active');
  }
  if (row.status !== 'draft') throw new HttpError(409, 'EDIT_LOCKED', 'Short is '+row.status);
  if (row.editRevision == null) throw new HttpError(409, 'SAVE_REQUIRED', 'Save this draft once before exporting');
  throw new HttpError(409, 'REVISION_CHANGED', 'Review the saved revision');
}

export async function startExport(userId, editId, revision) {
  const token = randomUUID();
  const scope = { userId, editId, editRevision: revision, status: 'draft', editSave: { $exists: false } };
  const row = await Short.findOneAndUpdate({ ...scope, exportStartToken: { $exists: false },
    renderRevision: { $ne: revision } }, { $set: { exportStartToken: token } }, { returnDocument: 'after' }).lean();
  if (!row) return acceptedOrConflict(await owned(userId, editId), revision);
  const held = { ...scope, _id: row._id, delivery: row.delivery, exportStartToken: token };
  const edit = await Edit.findOne({ _id: editId, shortId: row._id, userId }).lean();
  const moment = await Moment.exists({ _id: row.momentId, videoId: row.videoId, userId });
  // Release only a definite validation failure. An uncertain database outcome retains the claim.
  try {
    if (edit?.version !== revision) throw new HttpError(409, 'REVISION_CHANGED', 'Review the saved revision');
    checkApprovedEdit(edit, { ...row, renderRevision: revision }, { _id: row.videoId }, moment);
  } catch (error) {
    await Short.updateOne(held, { $unset: { exportStartToken: 1 } });
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, 'UNSUPPORTED_EDL', error.message);
  }
  let renderWatermark;
  if (edit.edl.watermarkKitId) {
    try { renderWatermark = await watermarkSnapshot(userId,edit.edl.watermarkKitId); }
    catch (error) {
      if (error instanceof HttpError) await Short.updateOne(held, { $unset: { exportStartToken: 1 } });
      throw error;
    }
  }
  const accepted = await Short.findOneAndUpdate(held, {
    $set: { renderRevision: revision, renderPercent: 0, status: 'approved', attempt: 1,
      ...(renderWatermark && { renderWatermark }) },
    $inc: { delivery: 1 }, $unset: { exportStartToken: 1, renderError: 1,
      ...(!renderWatermark && { renderWatermark: 1 }) },
  }, { returnDocument: 'after' }).lean();
  return accepted ? status(accepted) : acceptedOrConflict(await owned(userId, editId), revision);
}
