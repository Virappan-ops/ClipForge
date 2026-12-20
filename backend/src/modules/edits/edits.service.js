import { withAccount } from '../../services/accountLifecycle.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { Asset, Edit, Short, assertShortIndexReady } from '../../models/shorts.js';
import { Video, VideoDeletionJournal } from '../../models/media.js';
import { withOrderedVideoLeases } from '../../jobs/videoLease.js';
import { availableVideo } from '../analysis/analysis.service.js';
import { HttpError } from '../../utils/httpError.js';
import { legacyEdit, MAX_VIDEO_ASSETS, shortEdl, validateEdl } from '../shorts/edl.js';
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
    { $set: { editRevision: current.version, ...(current.lastSaveToken === token ? short.editSave.shortPatch : {}) }, $unset: { editSave: 1 } });
  return current;
}

function envelope(edit, short, edl = edit.edl) {
  return { id: edit._id, shortId: short._id, shortStatus: short.status, version: edit.version,
    editRevision: short.editRevision ?? null, edl };
}

export async function getOwnedEdit(userId, id) {
  let { edit, short } = await linked(userId, id);
  if (short.editSave) {
    await withAccount(userId,'edit-recovery',()=>finish(userId, short));
    ({ edit, short } = await linked(userId, id));
  }
  const old = legacyEdit(edit.edl);
  if (!old) {
    if (edit.edl.assets.some(asset => !/^(?:video|audio):[0-9a-f]{24}$/.test(asset.path))) {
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

export async function saveOwnedEdit(userId, id, version, input, shortPatch = undefined, generationOwner = undefined) {
  const needsCatalogLock = Array.isArray(input?.assets) && (
    input.assets.some(asset => ['audio', 'sfx'].includes(asset?.kind)) ||
    input.assets.filter(asset => asset?.kind === 'video').length > 1
  );
  if (needsCatalogLock) {
    return withAccount(userId, 'audio-catalog', () => saveDraft(userId, id, version, input, shortPatch, generationOwner));
  }
  return saveDraft(userId, id, version, input, shortPatch, generationOwner);
}

async function saveDraft(userId, id, version, input, shortPatch, generationOwner) {
  const current = await getOwnedEdit(userId, id);
  if (current.shortStatus !== 'draft') throw new HttpError(409, 'EDIT_LOCKED', 'Editing locked: Short is ' + current.shortStatus);
  if (current.version !== version) throw changed();
  let edl;
  try { edl = validateEdl(input); }
  catch (error) { throw new HttpError(400, 'INVALID_EDL', error.message); }
  if (edl.id !== current.edl.id) throw new HttpError(400, 'INVALID_EDL', 'Edit identity changed');
  const currentPrimaryVideo = current.edl.assets.find(a => a.kind === 'video');
  const videoAssets = edl.assets.filter(a => a.kind === 'video');
  if (!currentPrimaryVideo || videoAssets.length < 1 || videoAssets.length > MAX_VIDEO_ASSETS) {
    throw new HttpError(400, 'INVALID_ASSET', `Between 1 and ${MAX_VIDEO_ASSETS} video sources are supported`);
  }
  if (videoAssets[0].id !== currentPrimaryVideo.id ||
      videoAssets[0].path !== currentPrimaryVideo.path ||
      videoAssets[0].duration !== currentPrimaryVideo.duration) {
    throw new HttpError(400, 'INVALID_ASSET', 'Primary project video source cannot be replaced');
  }
  for (const asset of edl.assets) {
    if (asset.kind === 'video') {
      const m = /^video:([0-9a-f]{24})$/.exec(asset.path);
      if (!m) throw new HttpError(400, 'INVALID_ASSET', 'Unsupported video asset location');
      const vidId = m[1];
      const existing = current.edl.assets.find(a => a.id === asset.id);
      if (existing && (existing.kind !== asset.kind || existing.path !== asset.path || existing.duration !== asset.duration)) {
        throw new HttpError(400, 'INVALID_ASSET', 'Unsupported or altered source asset metadata');
      }
      const [ownedVideo, deletingJournal] = await Promise.all([
        Video.findOne({ _id: vidId, userId, status: { $ne: 'deleting' } }).lean(),
        VideoDeletionJournal.exists({ userId, videoId: vidId, operationType: 'delete' }),
      ]);
      if (!ownedVideo || deletingJournal) {
        throw new HttpError(400, 'INVALID_ASSET', 'Unsupported or unavailable source asset');
      }
      if (!existing) {
        const expectedDur = ownedVideo.meta?.duration;
        const hash = ownedVideo.ingest?.source?.sha256;
        const ingestOk = Boolean(ownedVideo.filePath && ownedVideo.proxyPath) &&
          (!hash || (ownedVideo.ingest?.proxyHash === hash && ownedVideo.ingest?.audioHash === hash && ownedVideo.ingest?.thumbnailHash === hash));
        if (!ingestOk || !Number.isFinite(expectedDur) || Math.abs(asset.duration - expectedDur) > 1e-3) {
          throw new HttpError(400, 'INVALID_ASSET', 'Imported video is not ready or duration mismatches source');
        }
      }
    } else if (asset.kind === 'audio' || asset.kind === 'sfx') {
      if (!/^audio:[0-9a-f]{24}$/.test(asset.path)) {
        throw new HttpError(400, 'INVALID_ASSET', 'Unsupported audio asset location');
      }
      const ownedAsset = await Asset.findOne({
        _id: asset.path.slice(6),
        userId,
        kind: asset.kind,
        status: { $ne: 'deleting' },
      }).lean();
      if (!ownedAsset || !Number.isFinite(ownedAsset.meta?.duration) ||
          Math.abs(asset.duration - ownedAsset.meta.duration) > 1e-4) {
        throw new HttpError(400, 'INVALID_ASSET', 'Unsupported or unavailable audio asset');
      }
    } else {
      throw new HttpError(400, 'INVALID_ASSET', 'Unsupported asset kind');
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
    editSave: { $exists: false }, exportStartToken: { $exists: false }, ...(generationOwner ?? {}) },
  { $set: { editSave: { token, version, edl, ...(shortPatch && { shortPatch }) } } }, { returnDocument: 'after' }).lean();
  if (!short) {
    if (await Short.exists({ userId, _id: current.shortId, editId: id, exportStartToken: { $exists: true } })) {
      throw new HttpError(409, 'EXPORT_START_IN_PROGRESS', 'Export start is unresolved');
    }
    throw changed();
  }
  const result = await withAccount(userId,'edit-recovery',()=>finish(userId, short));
  if (result.lastSaveToken !== token) throw changed();
  return envelope(result, { ...short, editRevision: result.version });
}

export async function reEditOwnedEdit(userId, id) {
  await assertShortIndexReady();
  const current = await getOwnedEdit(userId, id);
  const sourceShort = await Short.findOne({ userId, _id: current.shortId, editId: id }).lean();
  if (!sourceShort) throw missing();
  if (sourceShort.status === 'draft') {
    return { editId: current.id, shortId: sourceShort._id, status: sourceShort.status, reused: true };
  }
  if (!['ready', 'rejected'].includes(sourceShort.status)) {
    throw new HttpError(409, 'RENDER_IN_PROGRESS', 'Wait for the active export or cancellation to finish before re-editing');
  }
  const reEditVideoIds = [
    String(sourceShort.videoId),
    ...(current.edl.assets ?? [])
      .filter((a) => a.kind === 'video')
      .map((a) => /^video:([0-9a-f]{24})$/.exec(a.path)?.[1])
      .filter(Boolean),
  ];
  return withAccount(userId, 'audio-catalog', () => withOrderedVideoLeases(userId, reEditVideoIds, 'render', async (verify) => {
    const video = await availableVideo({ userId, videoId: sourceShort.videoId });
    for (const extraVid of new Set(reEditVideoIds)) {
      if (extraVid !== String(sourceShort.videoId)) {
        await availableVideo({ userId, videoId: extraVid });
      }
    }
    const existingDraft = await Short.findOne({
      userId,
      videoId: sourceShort.videoId,
      variantOf: sourceShort._id,
      renderKind: 'manual',
      status: 'draft',
      $or: [{ editRevision: 1, editId: { $type: 'objectId' } }, { editId: null }],
    }).lean();
    if (existingDraft?.editId) {
      return { editId: existingDraft.editId, shortId: existingDraft._id, status: existingDraft.status, reused: true };
    }
    const audioIds = (current.edl.assets ?? [])
      .filter((a) => a.kind === 'audio' || a.kind === 'sfx')
      .map((a) => /^audio:([0-9a-f]{24})$/.exec(a.path)?.[1])
      .filter(Boolean);
    if (audioIds.length) {
      const ownedAssets = await Asset.find({
        userId,
        _id: { $in: audioIds },
        status: { $ne: 'deleting' },
      }).select('_id').lean();
      if (ownedAssets.length !== new Set(audioIds).size) {
        throw new HttpError(409, 'ASSET_UNAVAILABLE', 'Referenced audio asset is no longer available');
      }
    }
    const newShortId = existingDraft?._id ?? new mongoose.Types.ObjectId();
    const clonedEdl = validateEdl({ ...structuredClone(current.edl), id: String(newShortId) });
    const layoutPreset = clonedEdl.layout?.preset || sourceShort.layout || 'gameplay_full';
    const baseTitle = (sourceShort.title || video.title || 'Untitled').replace(/ \(Edit\)$/, '');
    await verify();
    const createdShort = existingDraft ?? await Short.create({
      _id: newShortId,
      userId,
      videoId: sourceShort.videoId,
      renderKind: 'manual',
      variantOf: sourceShort._id,
      title: `${baseTitle} (Edit)`,
      description: sourceShort.description,
      hashtags: sourceShort.hashtags,
      metadataProvenance: { ...(sourceShort.metadataProvenance ?? {}), title: { source: 'deterministic', provider: null, model: null, requestedProvider: null, requestedModel: null, requestedSucceeded: false } },
      layout: layoutPreset,
      sourceStart: sourceShort.sourceStart,
      sourceEnd: sourceShort.sourceEnd,
      duration: clonedEdl.duration ?? sourceShort.duration,
      status: 'draft',
      delivery: 0,
      attempt: 0,
    });
    // Resume the same staged draft after either write loses its acknowledgement.
    // A successful link may already be visible. Never roll it back in a catch.
    const createdEdit = await Edit.findOneAndUpdate({userId, shortId:createdShort._id, version:1},
      {$setOnInsert:{edl:clonedEdl}}, {upsert:true,returnDocument:'after',runValidators:true}).lean();
    await verify();
    const linked = await Short.findOneAndUpdate(
      {userId, _id:createdShort._id, status:'draft', editId:null},
      {$set:{editId:createdEdit._id, editRevision:1}}, {returnDocument:'after'}).lean();
    if (!linked) throw new HttpError(409,'STATE_CHANGED','Draft state changed during creation');
    return {editId:createdEdit._id, shortId:linked._id, status:linked.status, reused:Boolean(existingDraft)};
  }));
}
