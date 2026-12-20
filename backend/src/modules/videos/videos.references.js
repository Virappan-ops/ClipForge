import path from 'node:path';
import mongoose from 'mongoose';
import { Video, VideoDeletionJournal } from '../../models/media.js';
import { Asset, Edit, Short } from '../../models/shorts.js';
import { assertStoredPath } from './videos.storage.js';

export async function loadVideoUsageMap(userId, videoIds) {
  const normalizedIds = [...new Set((videoIds ?? []).map((id) => String(id)).filter((id) => mongoose.isValidObjectId(id)))];
  const usageByVideoId = new Map(normalizedIds.map((id) => [id, []]));
  const unresolved = await Short.aggregate([
    { $match: { userId, renderKind: { $ne: 'brand' }, $or: [
      { status: { $in: ['admitting', 'approved', 'rendering', 'cancelling'] } },
      { attemptToken: { $type: 'string' } }, { renderLeaseToken: { $type: 'string' } },
      { exportStartToken: { $type: 'string' } },
    ] } },
    { $lookup: { from: Edit.collection.name, localField: 'editId', foreignField: '_id',
      let: { shortId: '$_id' }, pipeline: [
        { $match: { userId, $expr: { $eq: ['$shortId', '$$shortId'] } } },
        { $project: { version: 1 } },
      ], as: 'linked' } },
    { $match: { $or: [{ 'linked.0': { $exists: false } }, { $expr: { $and: [
      { $ne: [{ $ifNull: ['$renderRevision', null] }, null] },
      { $ne: ['$renderRevision', { $first: '$linked.version' }] },
    ] } }] } },
    { $limit: 1 }, { $project: { _id: 1 } },
  ]);
  const activeRender = unresolved.length > 0;
  if (!normalizedIds.length) return { usageByVideoId, activeRender };

  const refs = normalizedIds.map((id) => `video:${id}`);
  const refSet = new Set(refs);
  const objectIds = normalizedIds.map((id) => new mongoose.Types.ObjectId(id));
  const [edits, pendingOrActiveShorts] = await Promise.all([
    Edit.find({ userId, 'edl.assets.path': { $in: refs } }).select('_id shortId edl.assets.path').lean(),
    Short.find({
      userId,
      $or: [
        { 'editSave.edl.assets.path': { $in: refs } },
        { renderVideoIds: { $in: objectIds }, status: { $in: ['admitting', 'approved', 'rendering', 'cancelling'] } },
        { videoId: { $in: objectIds }, status: { $in: ['admitting', 'approved', 'rendering', 'cancelling'] } },
        { videoId: { $in: objectIds }, exportStartToken: { $type: 'string' } },
        { renderVideoIds: { $in: objectIds }, exportStartToken: { $type: 'string' } },
      ],
    }).select('_id title status renderKind editId videoId renderVideoIds editSave.edl.assets.path').lean(),
  ]);

  const shortIds = [...new Set(edits.map((e) => e.shortId).filter(Boolean).map(String))];
  const shorts = shortIds.length
    ? await Short.find({ userId, _id: { $in: shortIds } }).select('_id title status renderKind editId').lean()
    : [];
  const shortById = new Map(shorts.map((s) => [String(s._id), s]));

  const addRef = (videoId, entry) => {
    const list = usageByVideoId.get(videoId);
    if (!list) return;
    if (!list.some((item) => item.shortId === entry.shortId && item.editId === entry.editId)) {
      list.push(entry);
    }
  };

  for (const edit of edits) {
    const short = shortById.get(String(edit.shortId));
    const matched = new Set((edit.edl?.assets ?? []).map((a) => a?.path).filter((p) => refSet.has(p)));
    for (const p of matched) {
      addRef(p.slice(6), {
        shortId: String(edit.shortId),
        editId: String(short?.editId || edit._id),
        title: short?.title || 'Untitled project',
        status: short?.status || 'unknown',
        renderKind: short?.renderKind || 'short',
        editable: short?.status === 'draft',
      });
    }
  }

  for (const short of pendingOrActiveShorts) {
    const ids = new Set();
    for (const a of (short.editSave?.edl?.assets ?? [])) {
      if (refSet.has(a?.path)) ids.add(a.path.slice(6));
    }
    if (['admitting', 'approved', 'rendering', 'cancelling'].includes(short.status) || short.exportStartToken) {
      if (short.videoId && usageByVideoId.has(String(short.videoId))) ids.add(String(short.videoId));
      for (const rv of (short.renderVideoIds ?? [])) {
        if (usageByVideoId.has(String(rv))) ids.add(String(rv));
      }
    }
    for (const vid of ids) {
      addRef(vid, {
        shortId: String(short._id),
        editId: String(short.editId || short._id),
        title: short.title || 'Untitled project',
        status: short.status || 'unknown',
        renderKind: short.renderKind || 'short',
        editable: short.status === 'draft',
        pendingSave: Boolean(short.editSave),
      });
    }
  }

  return { usageByVideoId, activeRender };
}

export function normalizedStoredPath(filePath) {
  assertStoredPath(filePath);
  return process.platform === 'win32' ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
}

export async function hasOtherVideoReference(filePath, excludedVideoId) {
  const normalized = normalizedStoredPath(filePath);
  // This safety-only scan must include every owner; it returns no other user's document.
  for await (const video of Video.find({}).select('_id filePath proxyPath thumbPath stripPaths audioPath').lean().cursor()) {
    if (excludedVideoId && String(video._id) === String(excludedVideoId)) continue;
    for (const candidate of [video.filePath, video.proxyPath, video.thumbPath,
      ...(video.stripPaths || []), video.audioPath]) {
      if (candidate && normalizedStoredPath(candidate) === normalized) return true;
    }
  }
  for await (const asset of Asset.find({}).select('_id path audioPath').lean().cursor()) {
    if (excludedVideoId && String(asset._id) === String(excludedVideoId)) continue;
    for (const candidate of [asset.path, asset.audioPath]) {
      if (candidate && normalizedStoredPath(candidate) === normalized) return true;
    }
  }
  return false;
}

export async function hasAnyVideoReference(filePath) {
  return hasOtherVideoReference(filePath);
}

export async function hasAnyJournalReference(filePath) {
  const normalized = normalizedStoredPath(filePath);
  for await (const journal of VideoDeletionJournal.find({})
    .select('filePaths quarantineFiles').lean().cursor()) {
    const candidates = [...(journal.filePaths || []),
      ...(journal.quarantineFiles || []).map((file) => file.original)];
    for (const candidate of candidates) {
      if (candidate && normalizedStoredPath(candidate) === normalized) return true;
    }
  }
  return false;
}
