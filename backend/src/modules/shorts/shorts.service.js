import { Edit, Short } from '../../models/shorts.js';
import { availableVideo } from '../analysis/analysis.service.js';
import { HttpError } from '../../utils/httpError.js';
import layouts from './layouts.json' with { type: 'json' };
import { shortEdl } from './edl.js';
import { sourceDurationForEdit } from './shorts.media.js';

export const maxAttempts = 3;
export function publicShort(row) {
  const { _id, title, duration, layout, momentId, status, delivery, attempt, renderError } = row;
  return { id: _id, editId: row.editId, title, duration, layout, momentId, status, delivery, attempt, renderError,
    canRetry: status === 'approved' && attempt > maxAttempts };
}

async function insertOnce(Model, filter, fields) {
  try {
    return await Model.findOneAndUpdate(filter, { $setOnInsert: fields },
      { upsert: true, returnDocument: 'after', runValidators: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const existing = await Model.findOne(filter);
    if (!existing) throw error;
    return existing;
  }
}

export async function createShort(userId, moment, layout) {
  if (moment.state !== 'confirmed') throw new HttpError(409, 'UNCONFIRMED', 'Confirm the Moment first');
  if (!Object.hasOwn(layouts, layout)) throw new HttpError(400, 'INVALID_LAYOUT', 'Unsupported layout');
  const { start, end, videoId } = moment;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw new HttpError(409, 'INVALID_RANGE', 'Invalid Moment range');
  }
  const video = await availableVideo({ userId, videoId });
  const row = await insertOnce(Short, { userId, momentId: moment._id, delivery: { $exists: true } },
    { userId, momentId: moment._id, videoId, title: video.title, layout, duration: end - start,
      sourceStart: start, sourceEnd: end, status: 'draft', delivery: 0, attempt: 0 });
  if (row.editId) return row;
  const edit = await insertOnce(Edit, { userId, shortId: row._id }, {
    version: 1,
    edl: shortEdl({ videoId: row.videoId, momentId: row.momentId, start: row.sourceStart,
      end: row.sourceEnd, layout: row.layout }, await sourceDurationForEdit(video, row.sourceEnd)),
  });
  const linked = await Short.findOneAndUpdate({ userId, _id: row._id, editId: null },
    { $set: { editId: edit._id, editRevision: edit.version } }, { returnDocument: 'after' });
  return linked ?? Short.findOne({ userId, _id: row._id });
}

export async function transition(userId, id, action, delivery) {
  const scope = { userId, _id: id, editId: { $type: 'objectId' }, delivery,
    editSave: { $exists: false }, exportStartToken: { $exists: false } };
  let filter, update;
  if (action === 'reject') {
    filter = { ...scope, status: { $in: ['draft','approved'] } };
    update = { $set: { status: 'rejected' } };
  } else {
    filter = action === 'approve' ? { ...scope, status: 'draft' } :
      { ...scope, status: 'approved', attempt: { $gt: maxAttempts } };
    update = { $set: { status: 'approved', attempt: 1 }, $inc: { delivery: 1 }, $unset: { renderError: 1 } };
  }
  const row = await Short.findOneAndUpdate(filter, update, { returnDocument: 'after' });
  if (!row && await Short.exists({ userId, _id: id, editSave: { $exists: true } })) {
    throw new HttpError(409, 'EDIT_SAVE_PENDING', 'A draft save is pending. Open the timeline editor to finish it, then retry.');
  }
  if (!row) throw new HttpError(409, 'STATE_CHANGED', 'Short changed. Refresh its status.');
  return row;
}

