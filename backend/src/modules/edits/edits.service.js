import { randomUUID } from 'node:crypto';
import { Edit, Short } from '../../models/shorts.js';
import { Video } from '../../models/media.js';
import { HttpError } from '../../utils/httpError.js';
import { legacyEdit, shortEdl, validateEdl } from '../shorts/edl.js';
import { sourceDurationForEdit } from '../shorts/shorts.media.js';
import { captionTranscript, verifyEditCaptions } from './editCaptions.js';
import { watermarkSnapshot } from '../brand/brand.service.js';

const missing = () => new HttpError(404, 'NOT_FOUND', 'Edit unavailable');
const changed = () => new HttpError(409, 'REVISION_CHANGED', 'Review the current server revision');
async function linked(userId, id) {
  const edit = await Edit.findOne({ userId, _id: id }).lean();
  const short = edit && await Short.findOne({ userId, _id: edit.shortId, editId: id }).lean();
  if (!short) throw missing();
  return { edit, short };
}

// Any owner request can finish this durable intent after a process crash.
// The version predicate fences delayed helpers; the token scopes claim release.
async function finish(userId, short) {
  const { token, version, edl } = short.editSave;
  const scope = { userId, shortId: short._id, _id: short.editId };
  const written = await Edit.findOneAndUpdate({ ...scope, version }, {
    $set: { edl, lastSaveToken: token }, $inc: { version: 1 },
  }, { returnDocument: 'after' }).lean();
  const current = written ?? await Edit.findOne(scope).lean();
  if (!current || current.version <= version) throw missing();
  await Short.updateOne({ userId, _id: short._id, editId: short.editId, 'editSave.token': token },
    { $set: { editRevision: current.version }, $unset: { editSave: 1 } });
  return current;
}

function envelope(edit, short, edl = edit.edl) {
  return { id: edit._id, shortId: short._id, shortStatus: short.status, version: edit.version,
    editRevision: short.editRevision ?? null, edl };
}

export async function getOwnedEdit(userId, id) {
  let { edit, short } = await linked(userId, id);
  if (short.editSave) {
    await finish(userId, short);
    ({ edit, short } = await linked(userId, id));
  }
  const old = legacyEdit(edit.edl);
  if (!old) {
    if (edit.edl.assets.some(asset => !/^video:[0-9a-f]{24}$/.test(asset.path))) {
      throw new HttpError(422, 'UNSUPPORTED_ASSET', 'Edit contains an unsupported asset location');
    }
    return envelope(edit, short);
  }
  if (old.videoId !== String(short.videoId) || old.momentId !== String(short.momentId)) throw missing();
  const video = await Video.findOne({ userId, _id: short.videoId }).lean();
  if (!video) throw missing();
  return envelope(edit, short, shortEdl(old, await sourceDurationForEdit(video, old.end)));
}

export async function getCaptionTranscript(userId, id, useLatest) {
  const { edit, short } = await linked(userId, id);
  return captionTranscript(userId, short.videoId, useLatest ? undefined : edit.edl.captions?.source);
}

export async function saveOwnedEdit(userId, id, version, input) {
  const current = await getOwnedEdit(userId, id);
  if (current.shortStatus !== 'draft') throw new HttpError(409, 'EDIT_LOCKED', 'Editing locked: Short is ' + current.shortStatus);
  if (current.version !== version) throw changed();
  let edl;
  try { edl = validateEdl(input); }
  catch (error) { throw new HttpError(400, 'INVALID_EDL', error.message); }
  // T14b edits the existing authorized asset catalog. Importing assets belongs to a separate endpoint.
  if (edl.id !== current.edl.id) throw new HttpError(400, 'INVALID_EDL', 'Edit identity changed');
  for (const asset of edl.assets) {
    const original = current.edl.assets.find(a => a.id === asset.id);
    if (!original || asset.path !== original.path || asset.kind !== original.kind || asset.duration !== original.duration ||
        !/^video:[0-9a-f]{24}$/.test(asset.path) || !await Video.exists({ userId, _id: asset.path.slice(6) })) {
      throw new HttpError(400, 'INVALID_ASSET', 'Unsupported or unavailable source asset');
    }
  }
  if (edl.captions) {
    const short = await Short.findOne({ userId, _id: current.shortId, editId: id }).select('videoId').lean();
    if (!short) throw missing();
    await verifyEditCaptions(userId, short.videoId, edl);
  }
  if (edl.watermarkKitId) await watermarkSnapshot(userId,edl.watermarkKitId);
  const token = randomUUID();
  const short = await Short.findOneAndUpdate({ userId, _id: current.shortId, editId: id, status: 'draft',
    editSave: { $exists: false }, exportStartToken: { $exists: false } },
  { $set: { editSave: { token, version, edl } } }, { returnDocument: 'after' }).lean();
  if (!short) {
    if (await Short.exists({ userId, _id: current.shortId, editId: id, exportStartToken: { $exists: true } })) {
      throw new HttpError(409, 'EXPORT_START_IN_PROGRESS', 'Export start is unresolved');
    }
    throw changed();
  }
  const result = await finish(userId, short);
  if (result.lastSaveToken !== token) throw changed();
  return envelope(result, { ...short, editRevision: result.version });
}
