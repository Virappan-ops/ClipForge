import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import { AnalysisRun, SignalSet, Transcript } from '../../models/media.js';
import { Edit, Short } from '../../models/shorts.js';
import { artifactScope, availableVideo } from '../analysis/analysis.service.js';
import { HttpError } from '../../utils/httpError.js';
import layouts from './layouts.json' with { type: 'json' };
import { shortEdl } from './edl.js';
import { proxyDurationForEdit, sourceDurationForEdit } from './shorts.media.js';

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

const maxProxyTail = 0.1;
const timestampPrecision = 1e-6; // ffprobe reports MP4 stream duration to six decimal places.
const invalidRange = () => new HttpError(409, 'INVALID_RANGE', 'Adjust the Moment boundaries to fit the original video');

async function verifyProxyTail(userId, video, moment, sourceDuration) {
  const { start, end, videoId, analysisRunId } = moment;
  if (!analysisRunId || end > sourceDuration + maxProxyTail || sourceDuration - start < 15 ||
      sourceDuration - start > 59) throw invalidRange();
  const run = await AnalysisRun.findOne({ userId, videoId, _id: analysisRunId }).lean();
  const source = run?.params?.source;
  if (!source?.proxy || !video.proxyPath ||
      path.posix.basename(source.proxy) !== path.basename(video.proxyPath)) throw invalidRange();
  const signals = await SignalSet.findOne(artifactScope(run, 'signals')).select('artifact.duration').lean();
  const proxyDuration = await proxyDurationForEdit(video, source.hash);
  if (!Number.isFinite(proxyDuration) || proxyDuration <= sourceDuration ||
      proxyDuration > sourceDuration + maxProxyTail || end > proxyDuration + timestampPrecision ||
      !Number.isFinite(signals?.artifact?.duration) ||
      Math.abs(signals.artifact.duration - proxyDuration) > timestampPrecision) throw invalidRange();
  let expected = 0;
  const chunks = Transcript.find(artifactScope(run, 'transcribe')).select('chunkIndex words.s words.e')
    .sort({ chunkIndex: 1 }).lean().cursor();
  for await (const { chunkIndex, words } of chunks) {
    if (chunkIndex !== expected++ || words.some(({ s, e }) =>
      !Number.isFinite(s) || !Number.isFinite(e) ||
      (s < start && start < e) || (s < sourceDuration && sourceDuration < e))) throw invalidRange();
  }
  if (!expected) throw invalidRange();
}

export async function createShort(userId, moment, layout) {
  if (moment.state !== 'confirmed') throw new HttpError(409, 'UNCONFIRMED', 'Confirm the Moment first');
  if (!Object.hasOwn(layouts, layout)) throw new HttpError(400, 'INVALID_LAYOUT', 'Unsupported layout');
  const { start, end, videoId } = moment;
  const video = await availableVideo({ userId, videoId });
  const scope = { userId, momentId: moment._id, videoId, delivery: { $exists: true } };
  const existing = await Short.findOne(scope);
  if (existing?.editId) return existing;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) throw invalidRange();
  const sourceDuration = await sourceDurationForEdit(video, end, { probeOriginal: Boolean(moment.analysisRunId) });
  if (!Number.isFinite(sourceDuration) || sourceDuration <= 0) throw new Error('Original media duration unavailable');
  if (sourceDuration <= start) throw invalidRange();
  if (end > sourceDuration) await verifyProxyTail(userId, video, moment, sourceDuration);
  const sourceEnd = Math.min(end, sourceDuration);
  const bounds = { sourceStart: start, sourceEnd, duration: sourceEnd - start };
  const makeEdl = preset => shortEdl({ videoId, momentId: moment._id, start, end: sourceEnd,
    layout: preset }, sourceDuration);
  const preset = existing?.layout ?? layout;
  let edl = makeEdl(preset);
  const row = existing ?? await insertOnce(Short, scope,
    { userId, momentId: moment._id, videoId, title: video.title, layout, ...bounds,
      status: 'draft', delivery: 0, attempt: 0 });
  if (row.editId) return row;
  if (row.status !== 'draft' || row.delivery !== 0) throw new HttpError(409, 'SHORT_UNAVAILABLE', 'Short cannot be linked');
  if (row.layout !== preset) edl = makeEdl(row.layout); // A concurrent request may have chosen the layout first.
  const edit = await insertOnce(Edit, { userId, shortId: row._id, version: 1 }, { edl });
  if (isDeepStrictEqual(edit.edl, edl)) {
    const linked = await Short.findOneAndUpdate({ userId, _id: row._id, editId: null, status: 'draft', delivery: 0 },
      { $set: { ...bounds, editId: edit._id, editRevision: edit.version } }, { returnDocument: 'after' });
    if (linked) return linked;
  }
  const linked = await Short.findOne({ userId, _id: row._id, editId: { $type: 'objectId' } });
  if (linked) return linked;
  throw new HttpError(409, 'SHORT_UNAVAILABLE', 'Short could not be linked to the validated Edit');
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

