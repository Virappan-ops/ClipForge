import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createReadStream } from 'node:fs';
import { mkdir, open, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { Router } from 'express';
import mongoose from 'mongoose';
import multer from 'multer';
import { z } from 'zod';
import { checkedDirectory } from '../../config/storage.js';
import { requireAuth, requireAuthenticatedIdentity } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { User } from '../../models/user.js';
import { Video } from '../../models/media.js';
import { Asset, Edit, Short } from '../../models/shorts.js';
import { admit, release, withAccount } from '../../services/accountLifecycle.js';
import { HttpError } from '../../utils/httpError.js';
import {
  issuePlaybackTicket,
  playbackTicketBody,
  renewPlaybackTicket,
  revokePlaybackTicket,
} from '../videos/videos.playback.js';
import { assertStoredPath, mediaRoot, releaseActiveUpload, removeStoredFile } from '../videos/videos.storage.js';
import { requireAssetStreamAuth, streamAudioAsset } from '../videos/videos.stream.js';
import { getVideoWaveform, invalidateVideoTimelineCache } from '../videos/videos.timelineMedia.js';

const runFile = promisify(execFile);
const allowedAudioExts = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']);
const audioInputOptions = ['-protocol_whitelist', 'file', '-format_whitelist', 'mp3,wav,mov,aac,ogg,flac'];
const MAX_AUDIO_UPLOAD_BYTES = 100 * 1024 * 1024;
const MAX_AUDIO_DURATION_SEC = 3600;
const activeAudioUploads = new Set();

const uploadMetaSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  kind: z.enum(['audio', 'sfx']).default('audio'),
}).strict();

const listAssetsQuery = z.strictObject({
  includeHidden: z.enum(['0', '1']).optional(),
});

const waveformQuery = z.strictObject({
  start: z.coerce.number().finite().min(0).optional(),
  end: z.coerce.number().finite().positive().optional(),
  buckets: z.coerce.number().int().min(1).max(4000).default(400),
});

async function loadAssetUsageMap(userId, assetIds) {
  const usageByAssetId = new Map(assetIds.map((id) => [String(id), []]));
  // Brand jobs build a video-only EDL. Other workers read the locked linked Edit.
  // Keep deletion closed when an in-flight delivery's source cannot be identified.
  const unresolved = await Short.aggregate([
    { $match: { userId, renderKind: { $ne: 'brand' }, $or: [
      { status: { $in: ['approved', 'rendering', 'cancelling'] } },
      { attemptToken: { $type: 'string' } }, { renderLeaseToken: { $type: 'string' } },
    ] } },
    { $lookup: { from: Edit.collection.name, localField: 'editId', foreignField: '_id',
      let: { shortId: '$_id' }, pipeline: [
        { $match: { userId, $expr: { $eq: ['$shortId','$$shortId'] } } },
        { $project: { version: 1 } },
      ], as: 'linked' } },
    { $match: { $or: [{ 'linked.0': { $exists: false } }, { $expr: { $and: [
      { $ne: [{ $ifNull: ['$renderRevision', null] }, null] },
      { $ne: ['$renderRevision', { $first: '$linked.version' }] },
    ] } }] } },
    { $limit: 1 }, { $project: { _id: 1 } },
  ]);
  const activeRender = unresolved.length > 0;
  if (!assetIds.length) return { usageByAssetId, activeRender };

  const refs = assetIds.map((id) => `audio:${id}`);
  const refSet = new Set(refs);
  const [edits, pendingShorts] = await Promise.all([
    Edit.find({ userId, 'edl.assets.path': { $in: refs } }).select('_id shortId edl.assets.path').lean(),
    Short.find({ userId, 'editSave.edl.assets.path': { $in: refs } })
      .select('_id title status renderKind editId editSave.edl.assets.path')
      .lean(),
  ]);

  const shortIds = [...new Set(edits.map((e) => e.shortId).filter(Boolean).map(String))];
  const shorts = shortIds.length
    ? await Short.find({ userId, _id: { $in: shortIds } }).select('_id title status renderKind editId').lean()
    : [];
  const shortById = new Map(shorts.map((s) => [String(s._id), s]));

  const addRef = (assetId, entry) => {
    const list = usageByAssetId.get(assetId);
    if (!list) return;
    if (!list.some((item) => item.shortId === entry.shortId && item.editId === entry.editId)) {
      list.push(entry);
    }
  };

  for (const edit of edits) {
    const short = shortById.get(String(edit.shortId));
    const matchedPaths = new Set((edit.edl?.assets ?? []).map((a) => a?.path).filter((p) => refSet.has(p)));
    for (const p of matchedPaths) {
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

  for (const short of pendingShorts) {
    const matchedPaths = new Set((short.editSave?.edl?.assets ?? []).map((a) => a?.path).filter((p) => refSet.has(p)));
    for (const p of matchedPaths) {
      addRef(p.slice(6), {
        shortId: String(short._id),
        editId: String(short.editId || short._id),
        title: short.title || 'Untitled project',
        status: short.status || 'unknown',
        renderKind: short.renderKind || 'short',
        editable: short.status === 'draft',
        pendingSave: true,
      });
    }
  }

  return { usageByAssetId, activeRender };
}

function presentAsset(asset, usage = [], activeRender = false) {
  return {
    _id: asset._id,
    kind: asset.kind,
    title: asset.title,
    originalName: asset.originalName,
    hiddenFromLibrary: Boolean(asset.hiddenFromLibrary),
    usage,
    canDelete: usage.length === 0 && !activeRender,
    activeRenderBlocked: activeRender,
    meta: asset.meta,
    createdAt: asset.createdAt,
  };
}

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', result.error.flatten());
  return result.data;
}

async function sha256File(filePath) {
  const hash = createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

export async function probeAudioFile(filePath) {
  let result;
  try {
    result = await runFile('ffprobe', [
      '-v', 'error', ...audioInputOptions,
      '-show_format', '-show_streams', '-of', 'json', filePath,
    ], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false });
  } catch {
    throw new HttpError(400, 'INVALID_AUDIO', 'File is not a readable audio file');
  }
  let data;
  try { data = JSON.parse(result.stdout); } catch { /* handled below */ }
  const streams = data?.streams ?? [];
  const audio = streams.find(s => s.codec_type === 'audio');
  const realVideo = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const formatDuration = Number(data?.format?.duration);
  const streamDuration = Number(audio?.duration);
  const duration = Number.isFinite(formatDuration) && formatDuration > 0 ? formatDuration : streamDuration;
  if (!audio || realVideo || !Number.isFinite(duration) || duration <= 0 || duration > MAX_AUDIO_DURATION_SEC) {
    throw new HttpError(400, 'INVALID_AUDIO', 'Audio file must contain a valid audio stream (<= 60 min)');
  }
  const sampleRate = Number(audio.sample_rate) || 48000;
  const channels = Number(audio.channels) || 2;
  return { duration, sampleRate, channels, acodec: audio.codec_name || 'unknown' };
}

export async function convertAudioWave(source, wavePath, limitSeconds = MAX_AUDIO_DURATION_SEC) {
  await runFile('ffmpeg', [
    '-nostdin', '-v', 'error', '-y', ...audioInputOptions, '-i', source,
    '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-c:a', 'pcm_s16le',
    '-t', String(limitSeconds + 1), wavePath,
  ], { timeout: 30000, windowsHide: true, shell: false });
  const waveStat = await stat(wavePath);
  const decoded = await probeAudioFile(wavePath);
  if (decoded.duration > limitSeconds) throw new HttpError(400, 'INVALID_AUDIO', 'Decoded audio exceeds the duration limit');
  return waveStat;
}

export function createAudioUpload({ maxBytes = MAX_AUDIO_UPLOAD_BYTES } = {}) {
  const openStreams = new WeakMap();
  const storage = {
    _handleFile(request, file, callback) {
      void (async () => {
        const ext = path.extname(file.originalname).toLowerCase();
        const assetId = new mongoose.Types.ObjectId();
        const filename = randomUUID() + ext;
        const filePath = path.join(mediaRoot, filename);
        assertStoredPath(filePath);
        await mkdir(mediaRoot, { recursive: true });
        checkedDirectory(mediaRoot);
        file.uploadClaim = await admit(request.user._id, 'upload', filename, path.resolve(mediaRoot), String(assetId));
        file.path = filePath;
        activeAudioUploads.add(path.resolve(filePath));
        const output = fs.createWriteStream(filePath, { flags: 'wx' });
        openStreams.set(file, output);
        pipeline(file.stream, output, async (error) => {
          openStreams.delete(file);
          if (error) {
            activeAudioUploads.delete(path.resolve(filePath));
            try { if (error.code !== 'EEXIST') await unlink(filePath); } catch (cleanupError) {
              if (cleanupError.code !== 'ENOENT') return callback(new AggregateError([error, cleanupError], 'Upload cleanup failed'));
            }
            try { await release(request.user._id, file.uploadClaim); } catch (failure) { return callback(failure); }
            return callback(error);
          }
          return callback(null, {
            path: filePath,
            filename, assetId,
            uploadClaim: file.uploadClaim,
            size: output.bytesWritten,
            originalname: file.originalname,
          });
        });
      })().catch((error) => {
        if (file.path) activeAudioUploads.delete(path.resolve(file.path));
        callback(error);
      });
    },
    _removeFile(request, file, callback) {
      const filePath = file.path;
      try { assertStoredPath(filePath); } catch (error) { callback(error); return; }
      const output = openStreams.get(file);
      const finish = () => {
        unlink(filePath).catch((err) => { if (err.code !== 'ENOENT') throw err; })
          .then(() => (file.uploadClaim ? release(request.user._id, file.uploadClaim) : undefined))
          .then(() => {
            activeAudioUploads.delete(path.resolve(filePath));
            callback(null);
          }, (err) => {
            activeAudioUploads.delete(path.resolve(filePath));
            callback(err.code === 'ENOENT' ? null : err);
          });
      };
      if (output && !output.closed) {
        output.once('close', finish);
        output.destroy();
      } else finish();
    },
  };
  return multer({
    storage,
    fileFilter: (_req, file, callback) => {
      if (!allowedAudioExts.has(path.extname(file.originalname).toLowerCase())) {
        return callback(new HttpError(400, 'INVALID_AUDIO', 'Unsupported audio extension'));
      }
      return callback(null, true);
    },
    limits: { fileSize: maxBytes, files: 1, fields: 4, parts: 5, fieldSize: 1024 },
  }).single('audio');
}

export function createAssetsRouter({ uploadMiddleware = createAudioUpload(), rollbackFile = removeStoredFile } = {}) {
  const router = Router();

  router.get('/:id/stream', requireAssetStreamAuth, requireOwned(Asset), streamAudioAsset);

  const ticketOp = handler => [requireAuthenticatedIdentity, requireOwned(Asset), async (req, res) => {
    const result = await withAccount(req.user.id, 'playback-ticket', () => handler(req, res));
    if (res.destroyed) return;
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    if (result === undefined) res.status(204).end();
    else res.json(result);
  }];

  router.post('/:id/stream-ticket', ticketOp(async (request, response) => {
    const asset = response.locals.resource;
    if (asset.status === 'deleting' || !['audio', 'sfx'].includes(asset.kind)) {
      throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
    }
    return issuePlaybackTicket(request.user._id, asset._id, request.authenticatedSessionVersion, {
      sessionId: request.authenticatedSessionId,
      resourceType: 'asset',
    });
  }));

  router.post('/:id/stream-ticket/renew', ticketOp(async (request, response) => {
    const { ticket } = parse(playbackTicketBody, request.body);
    return renewPlaybackTicket(ticket, request.user._id, response.locals.resource._id, request.authenticatedSessionVersion, {
      sessionId: request.authenticatedSessionId,
      resourceType: 'asset',
    });
  }));

  router.post('/:id/stream-ticket/revoke', ticketOp(async (request, response) => {
    const { ticket } = parse(playbackTicketBody, request.body);
    await revokePlaybackTicket(ticket, request.user._id, response.locals.resource._id, request.authenticatedSessionId, {
      resourceType: 'asset',
    });
  }));

  router.use(requireAuth);

  router.get('/', async (request, response) => {
    const query = parse(listAssetsQuery, request.query);
    const includeHidden = query.includeHidden === '1';
    const baseFilter = { userId: request.user._id, kind: { $in: ['audio', 'sfx'] }, status: { $ne: 'deleting' } };
    const listFilter = includeHidden ? baseFilter : { ...baseFilter, hiddenFromLibrary: { $ne: true } };
    const [assets, hiddenCount, assetUsage, videoUsage] = await Promise.all([
      Asset.find(listFilter)
        .sort({ createdAt: -1 })
        .select('_id kind title originalName hiddenFromLibrary meta createdAt')
        .lean(),
      Asset.countDocuments({ ...baseFilter, hiddenFromLibrary: true }),
      Asset.aggregate([
        { $match: { userId: request.user._id, status: { $ne: 'deleting' } } },
        { $group: { _id: null, bytes: { $sum: { $add: [{ $ifNull: ['$meta.size', 0] }, { $ifNull: ['$meta.waveSize', 0] }] } } } },
      ]),
      Video.aggregate([
        { $match: { userId: request.user._id } },
        { $group: { _id: null, bytes: { $sum: '$meta.size' } } },
      ]),
    ]);
    const { usageByAssetId, activeRender } = await loadAssetUsageMap(
      request.user._id,
      assets.map((a) => String(a._id)),
    );
    const enriched = assets.map((a) => presentAsset(a, usageByAssetId.get(String(a._id)) ?? [], activeRender));
    const audioStorageBytes = assetUsage[0]?.bytes || 0;
    const totalStorageBytes = (videoUsage[0]?.bytes || 0) + audioStorageBytes;
    response.json({ assets: enriched, hiddenCount, activeRender, audioStorageBytes, totalStorageBytes });
  });

  router.post('/audio', (request, response, next) => {
    uploadMiddleware(request, response, (error) => {
      if (error?.storageErrors?.length) return next(new Error('Upload cleanup failed'));
      if (error instanceof multer.MulterError) {
        return next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
          'UPLOAD_ERROR', error.code === 'LIMIT_FILE_SIZE' ? 'Audio exceeds 100 MiB size limit' : 'Invalid audio upload'));
      }
      return next(error);
    });
  }, async (request, response) => {
    if (!request.file) throw new HttpError(400, 'VALIDATION_ERROR', 'Audio file is required');
    const file = request.file;
    let wavePath = null;
    let rollbackSafe = true;
    try {
      const input = parse(uploadMetaSchema, request.body ?? {});
      const probed = await probeAudioFile(file.path);
      const sha256 = await sha256File(file.path);
      const assetId = file.assetId;
      const derivedFile = assetId + '-' + sha256.slice(0, 16) + '-audio.wav';
      rollbackSafe = false;
      const bound = await User.updateOne({ _id: request.user._id, accountOperations: {
        $elemMatch: { token: file.uploadClaim, file: file.filename, derivedFile: { $exists: false } },
      } }, { $set: { 'accountOperations.$.derivedFile': derivedFile } }, { writeConcern: { w: 'majority', j: true } });
      if (!bound.modifiedCount) throw new Error('Audio upload intent unavailable');
      rollbackSafe = true;
      const destination = path.join(mediaRoot, derivedFile);
      assertStoredPath(destination);
      const reserved = await open(destination, 'wx');
      wavePath = destination;
      await reserved.close();
      const waveStat = await convertAudioWave(file.path, wavePath);
      const baseTitle = path.parse(file.originalname || 'Audio').name.slice(0, 180) || 'Audio clip';
      if (waveStat.size > MAX_AUDIO_DURATION_SEC * 16000 + 1024) throw new HttpError(400, 'INVALID_AUDIO', 'Decoded audio exceeds the duration limit');
      const waveHash = await sha256File(wavePath);
      rollbackSafe = false;
      const asset = await new Asset({
        _id: assetId,
        userId: request.user._id,
        kind: input.kind,
        title: input.title || baseTitle,
        originalName: path.basename(file.originalname || file.filename).slice(0, 200),
        path: file.path,
        audioPath: wavePath,
        status: 'ready',
        meta: {
          ...probed,
          size: file.size,
          waveSize: waveStat.size, waveHash,
          sha256,
        },
      }).save({ writeConcern: { w: 'majority', j: true } }).catch(async error => {
        const existing = await Asset.findOne({ _id: assetId, userId: request.user._id, path: file.path,
          audioPath: wavePath, status: 'ready', 'meta.sha256': sha256, 'meta.waveHash': waveHash }).readConcern('majority');
        if (!existing) throw error;
        return existing;
      });
      if (file.uploadClaim) {
        await release(request.user._id, file.uploadClaim);
        file.uploadClaim = null;
      }
      return response.status(201).json({
        asset: presentAsset(asset, [], false),
      });
    } catch (error) {
      if (rollbackSafe) {
        if (wavePath) await rollbackFile(wavePath);
        await rollbackFile(file.path);
        if (file.uploadClaim) await release(request.user._id, file.uploadClaim);
      }
      throw error;
    } finally {
      activeAudioUploads.delete(path.resolve(file.path));
      releaseActiveUpload(file.path);
    }
  });

  router.get('/:id/waveform', requireOwned(Asset), async (request, response) => {
    const asset = response.locals.resource;
    const query = parse(waveformQuery, request.query);
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once('close', abort);
    try {
      const resource = {
        _id: asset._id,
        userId: asset.userId,
        status: asset.status,
        audioPath: asset.audioPath,
        meta: asset.meta,
        ingest: { audioHash: asset.meta?.sha256 },
      };
      const media = await getVideoWaveform(resource, query, controller.signal);
      if (controller.signal.aborted || response.destroyed || response.writableEnded) return;
      response.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }).json(media);
    } catch (error) {
      if ((error?.name === 'AbortError' || error?.code === 'ABORT_ERR') && controller.signal.aborted) {
        if (!response.headersSent && !response.destroyed && !response.writableEnded) response.status(499).end();
        return;
      }
      throw error;
    } finally {
      response.off('close', abort);
    }
  });

  router.get('/:id/usage', requireOwned(Asset), async (request, response) => {
    const asset = response.locals.resource;
    if (!['audio', 'sfx'].includes(asset.kind)) throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
    const { usageByAssetId, activeRender } = await loadAssetUsageMap(request.user._id, [String(asset._id)]);
    const usage = usageByAssetId.get(String(asset._id)) ?? [];
    response.json({
      assetId: asset._id,
      hiddenFromLibrary: Boolean(asset.hiddenFromLibrary),
      usage,
      activeRender,
      canDelete: usage.length === 0 && !activeRender,
    });
  });

  for (const [action, hiddenValue] of [['hide', true], ['restore', false]]) {
    router.post(`/:id/${action}`, requireOwned(Asset), async (request, response) => {
      if (Object.keys(request.body ?? {}).length) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'Expected an empty body');
      }
      const asset = response.locals.resource;
      if (!['audio', 'sfx'].includes(asset.kind)) throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
      const updated = await withAccount(request.user._id, 'audio-catalog', async () => {
        const next = await Asset.findOneAndUpdate(
          { _id: asset._id, userId: request.user._id, status: { $ne: 'deleting' } },
          { $set: { hiddenFromLibrary: hiddenValue } },
          { returnDocument: 'after' },
        )
          .select('_id kind title originalName hiddenFromLibrary meta createdAt')
          .lean();
        if (!next) throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Asset deletion is in progress');
        return next;
      });
      const { usageByAssetId, activeRender } = await loadAssetUsageMap(request.user._id, [String(asset._id)]);
      response.json({
        asset: presentAsset(updated, usageByAssetId.get(String(asset._id)) ?? [], activeRender),
      });
    });
  }

  router.delete('/:id', requireOwned(Asset), async (request, response) => {
    const asset = response.locals.resource;
    const assetRef = `audio:${asset._id}`;
    await withAccount(request.user._id, 'audio-catalog', async () => {
      const { usageByAssetId, activeRender } = await loadAssetUsageMap(request.user._id, [String(asset._id)]);
      const projects = usageByAssetId.get(String(asset._id)) ?? [];
      const pending = await Short.exists({ userId: request.user._id, 'editSave.edl.assets.path': assetRef });
      if (pending) {
        throw new HttpError(409, 'ASSET_IN_USE', 'An edit save references this audio clip', { projects });
      }
      const inEdit = await Edit.exists({ userId: request.user._id, 'edl.assets.path': assetRef });
      if (inEdit) {
        const names = projects.map((p) => `${p.title} (${p.status})`).slice(0, 3).join(', ');
        const suffix = names ? ` Used by: ${names}. Use Hide from library to keep existing exports intact.` : '';
        throw new HttpError(
          409,
          'ASSET_IN_USE',
          `Remove this audio clip from your timeline edits before deleting the file.${suffix}`,
          { projects },
        );
      }
      if (activeRender) {
        throw new HttpError(409, 'RENDER_IN_PROGRESS', 'Deletion paused while a render’s source edit cannot be verified');
      }
      await Asset.updateOne({ _id: asset._id, userId: request.user._id }, { $set: { status: 'deleting' } });
      invalidateVideoTimelineCache(request.user._id, asset._id);
      if (asset.audioPath) await removeStoredFile(asset.audioPath);
      await removeStoredFile(asset.path);
      await Asset.deleteOne({ _id: asset._id, userId: request.user._id });
    });
    response.status(204).end();
  });

  return router;
}

export const assetsRouter = createAssetsRouter();
