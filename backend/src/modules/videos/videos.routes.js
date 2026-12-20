import { release, withAccount } from '../../services/accountLifecycle.js';
import { Router } from 'express';
import { uploadAdmission } from '../../middleware/resourceAdmission.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import multer from 'multer';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { z } from 'zod';
import { requireAuth, requireAuthenticatedIdentity } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { Video, PermissionRecord, VideoDeletionJournal, IngestOutbox, AnalysisRun } from '../../models/media.js';
import { Asset, Short } from '../../models/shorts.js';
import { AuditLog } from '../../models/operations.js';
import { HttpError } from '../../utils/httpError.js';
import { upload, probeVideo, removeStoredFile, removeQuarantinedFile,
  releaseActiveUpload } from './videos.storage.js';
import { deleteVideoForUser } from './videos.delete.js';
import { loadVideoUsageMap } from './videos.references.js';
import { createIngestOutbox } from '../../jobs/ingestOutbox.js';
import {
  issuePlaybackTicket,
  playbackTicketBody,
  renewPlaybackTicket,
  revokePlaybackTicket,
} from './videos.playback.js';
import { requireStreamAuth, streamVideoProxy, streamVideoThumbnail } from './videos.stream.js';
import { getVideoFilmstrip, getVideoWaveform } from './videos.timelineMedia.js';
import { canonicalYouTubeUrl } from '../../../../scripts/t20-downloader/protocol.mjs';
import { downloadUrlVideo, urlImportEnabled } from './videos.import.js';

export function createVideoRouter({ uploadMiddleware = upload, unlinkFile, renameFile,
  importEnabled = urlImportEnabled, download = downloadUrlVideo } = {}) {
const videoRouter = Router();
const removeQuarantine = unlinkFile ? (filePath, operationId) =>
  removeQuarantinedFile(filePath, operationId, { unlinkFile }) : removeQuarantinedFile;
videoRouter.get('/:id/stream', requireStreamAuth, requireOwned(Video), streamVideoProxy);
const ticketOperation = handler => [requireAuthenticatedIdentity, requireOwned(Video), async (req, res) => {
  const result = await withAccount(req.user.id, 'playback-ticket', () => handler(req, res));
  if (res.destroyed) return;
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (result === undefined) res.status(204).end();
  else res.json(result);
}];
videoRouter.post('/:id/stream-ticket', ticketOperation(async (request, response) => {
  const video = response.locals.resource;
  if (video.status === 'deleting' || await VideoDeletionJournal.exists({ userId: request.user._id, videoId: video._id })) {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Video deletion is in progress');
  }
  if (!video.proxyPath || !video.ingest?.proxyHash) {
    throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
  }
  return issuePlaybackTicket(request.user._id, video._id, request.authenticatedSessionVersion, { sessionId: request.authenticatedSessionId });
}));

videoRouter.post('/:id/stream-ticket/renew', ticketOperation(async (request, response) => {
  const { ticket } = parse(playbackTicketBody, request.body);
  return renewPlaybackTicket(ticket, request.user._id, response.locals.resource._id, request.authenticatedSessionVersion, { sessionId: request.authenticatedSessionId });
}));

videoRouter.post('/:id/stream-ticket/revoke', ticketOperation(async (request, response) => {
  const { ticket } = parse(playbackTicketBody, request.body);
  await revokePlaybackTicket(ticket, request.user._id, response.locals.resource._id, request.authenticatedSessionId);
}));

videoRouter.use(requireAuth);

const permissionFields = z.object({
  type: z.enum(['self-recorded', 'licensed', 'public-domain', 'none']),
  creatorName: z.string().trim().max(200).optional(),
  sourceUrl: z.url().max(2000).optional(),
  evidenceNote: z.string().trim().max(2000).optional(),
}).strict();
const uploadFields = permissionFields.extend({
  title: z.string().trim().min(1).max(200),
  game: z.string().trim().min(1).max(100).default('gta6'),
});
const importFields = uploadFields.extend({
  type: z.literal('licensed'),
  sourceUrl: z.string().max(2048),
  attested: z.literal(true),
});
const importLimiter = createRateLimiter({ windowMs: 60_000, limit: 3,
  keyMode: 'user',
  handler: (_request, _response, next) => next(new HttpError(429, 'IMPORT_RATE_LIMIT', 'Too many URL import requests.')),
});
let importing = false;
const listFields = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  status: z.string().trim().max(40).optional(),
  creator: z.string().trim().max(200).optional(),
  game: z.string().trim().max(100).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  includeUsage: z.enum(['0', '1']).optional(),
}).strict();

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', result.error.flatten());
  return result.data;
}
function escapeRegex(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

videoRouter.get('/', async (request, response) => {
  const input = parse(listFields, request.query);
  const filter = { userId: request.user._id };
  if (input.status) filter.status = input.status;
  if (input.game) filter.game = input.game;
  if (input.creator) filter.creatorName = new RegExp(escapeRegex(input.creator), 'i');
  if (input.search) filter.title = new RegExp(escapeRegex(input.search), 'i');
  if (input.from || input.to) {
    filter.createdAt = {};
    if (input.from) filter.createdAt.$gte = new Date(`${input.from}T00:00:00.000Z`);
    if (input.to) filter.createdAt.$lt = new Date(Date.parse(`${input.to}T00:00:00.000Z`) + 86400000);
  }
  const [videos, total, usage, assetUsage] = await Promise.all([
    Video.find(filter).sort({ createdAt: -1 }).skip((input.page - 1) * input.limit).limit(input.limit).lean(),
    Video.countDocuments(filter),
    Video.aggregate([{ $match: { userId: request.user._id } }, { $group: { _id: null, bytes: { $sum: '$meta.size' } } }]),
    Asset.aggregate([{ $match: { userId: request.user._id, status: { $ne: 'deleting' } } },
      { $group: { _id: null, bytes: { $sum: { $add: [{ $ifNull: ['$meta.size', 0] }, { $ifNull: ['$meta.waveSize', 0] }] } } } }]),
  ]);
  const videoObjectIds = videos.map((v) => v._id);
  const [shortCounts, latestRuns] = videoObjectIds.length
    ? await Promise.all([
      Short.aggregate([
        { $match: { userId: request.user._id, videoId: { $in: videoObjectIds }, renderKind: { $ne: 'brand' }, delivery: { $exists: true } } },
        { $group: { _id: '$videoId', shortsCount: { $sum: 1 }, readyShortsCount: { $sum: { $cond: [{ $eq: ['$status', 'ready'] }, 1, 0] } } } },
      ]),
      AnalysisRun.aggregate([
        { $match: { userId: request.user._id, videoId: { $in: videoObjectIds } } },
        { $sort: { createdAt: -1, _id: -1 } },
        { $group: { _id: '$videoId', status: { $first: '$status' }, runId: { $first: '$_id' } } },
      ]),
    ])
    : [[], []];
  const shortCountByVideo = new Map(shortCounts.map((r) => [String(r._id), r]));
  const runByVideo = new Map(latestRuns.map((r) => [String(r._id), r]));
  const enrichedVideos = videos.map((v) => {
    const idStr = String(v._id);
    const sc = shortCountByVideo.get(idStr);
    const lr = runByVideo.get(idStr);
    return {
      ...v,
      shortsCount: sc?.shortsCount ?? 0,
      readyShortsCount: sc?.readyShortsCount ?? 0,
      latestAnalysisStatus: lr?.status ?? null,
      latestAnalysisId: lr?.runId ? String(lr.runId) : null,
    };
  });
  response.json({
    videos: input.includeUsage === '1'
      ? await (async () => {
          const { usageByVideoId, activeRender } = await loadVideoUsageMap(
            request.user._id,
            videos.map((v) => String(v._id)),
          );
          return enrichedVideos.map((v) => {
            const vidUsage = usageByVideoId.get(String(v._id)) ?? [];
            return { ...v, usage: vidUsage, activeRenderBlocked: activeRender, canDelete: vidUsage.length === 0 && !activeRender };
          });
        })()
      : enrichedVideos,
    page: input.page, limit: input.limit, total, storageBytes: (usage[0]?.bytes || 0) + (assetUsage[0]?.bytes || 0),
  });
});

videoRouter.get('/import/config', (_request, response) => response.json({ enabled: importEnabled() }));
videoRouter.post('/import', (request, _response, next) => {
  if (!importEnabled()) return next(new HttpError(403, 'IMPORT_DISABLED', 'URL import is disabled. Upload a file instead.'));
  return next();
}, importLimiter, async (request, response) => {
  const input = parse(importFields, request.body);
  const sourceUrl = canonicalYouTubeUrl(input.sourceUrl);
  if (!sourceUrl) throw new HttpError(400, 'INVALID_IMPORT_URL', 'Enter a supported YouTube video URL.');
  if (importing) throw new HttpError(429, 'IMPORT_BUSY', 'Another URL import is in progress.');
  importing = true;
  const abort = new AbortController();
  const onClose = () => abort.abort();
  response.once('close', onClose);
  try {
    const file = await download(sourceUrl, abort.signal, request.user._id);
    return await acceptVideo(response, request.user._id, file, { ...input, sourceUrl }, 'url');
  } finally {
    response.removeListener('close', onClose);
    importing = false;
  }
});

videoRouter.post('/', uploadAdmission, (request, response, next) => {
  uploadMiddleware(request, response, (error) => {
    if (error?.storageErrors?.length) return next(new Error('Upload cleanup failed'));
    if (error instanceof multer.MulterError) {
      return next(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400,
        'UPLOAD_ERROR', error.code === 'LIMIT_FILE_SIZE' ? 'Video exceeds size limit' : 'Invalid upload'));
    }
    return next(error);
  });
}, async (request, response) => {
  if (!request.file) throw new HttpError(400, 'VALIDATION_ERROR', 'Video file is required');
  return acceptVideo(response, request.user._id, request.file, () => parse(uploadFields, request.body), 'upload');
});

async function acceptVideo(response, userId, file, input, sourceType) {
  let journal;
  try {
    if (typeof input === 'function') input = input();
    const meta = await probeVideo(file.path, file.size, { imported: sourceType === 'url' });
    const videoId = new mongoose.Types.ObjectId();
    const permissionId = new mongoose.Types.ObjectId();
    const videoFields = {
      _id: videoId, userId, title: input.title, game: input.game,
      sourceType, filePath: file.path, creatorName: input.creatorName,
      sourceUrl: input.sourceUrl, meta, status: 'uploaded',
    };
    const permissionFields = {
      _id: permissionId, userId, videoId, type: input.type,
      creatorName: input.creatorName, sourceUrl: input.sourceUrl,
      evidenceNote: input.evidenceNote, attestedAt: new Date(), attestedBy: userId,
    };
    journal = await VideoDeletionJournal.create({ userId, videoId,
      operationId: randomUUID(), operationType: 'upload_rollback',
      videoSnapshot: videoFields, permissionSnapshots: [permissionFields],
      filePaths: [file.path], stage: 'prepared' });
    if (file.uploadClaim) await release(userId,file.uploadClaim); // Ownership transferred to the rollback journal.
    const video = await Video.create({
      ...videoFields,
    });
    const permission = await PermissionRecord.create(permissionFields);
    await Video.updateOne({ _id: video._id, userId }, { $set: { permissionId } });
    video.permissionId = permissionId;
    // The Mongo outbox is durable before the upload is acknowledged. Redis is not required here.
    await createIngestOutbox(userId, videoId);
    const removed = await VideoDeletionJournal.deleteOne({ _id: journal._id, userId, videoId,
      operationType: 'upload_rollback' });
    if (removed.deletedCount !== 1) throw new Error('Upload journal cleanup was not confirmed');
    journal = null;
    return response.status(201).json({ video, permission });
  } catch (error) {
    if (!journal) {
      await removeStoredFile(file.path);
      if (file.uploadClaim) await release(userId,file.uploadClaim);
      throw error;
    }
    const key = { _id: journal._id, userId, videoId: journal.videoId,
      operationType: 'upload_rollback' };
    try {
      const marked = await VideoDeletionJournal.updateOne(key,
        { $set: { stage: 'upload_rollback', lastError: String(error.message).slice(0, 500) } });
      if (marked.matchedCount !== 1) throw new Error('Upload recovery journal is missing', { cause: error });
      await PermissionRecord.deleteMany({ userId, videoId: journal.videoId });
      await Video.deleteOne({ _id: journal.videoId, userId });
      if (await Video.exists({ _id: journal.videoId, userId }) ||
          await PermissionRecord.exists({ userId, videoId: journal.videoId })) {
        throw new Error('Upload database rollback was not confirmed', { cause: error });
      }
      const outboxScope = { userId, videoId: journal.videoId };
      await IngestOutbox.deleteMany(outboxScope);
      if (await IngestOutbox.exists(outboxScope)) {
        throw new Error('Upload ingest outbox rollback was not confirmed', { cause: error });
      }
      await removeStoredFile(file.path);
      await VideoDeletionJournal.deleteOne(key);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Upload rollback needs recovery',
        { cause: rollbackError });
    }
    throw error;
  } finally {
    releaseActiveUpload(file.path);
  }
}

videoRouter.get('/:id/usage', requireOwned(Video), async (request, response) => {
  const video = response.locals.resource;
  const { usageByVideoId, activeRender } = await loadVideoUsageMap(request.user._id, [String(video._id)]);
  const usage = usageByVideoId.get(String(video._id)) ?? [];
  response.json({ videoId: video._id, usage, activeRender, canDelete: usage.length === 0 && !activeRender });
});
videoRouter.get('/:id/thumbnail', requireOwned(Video), streamVideoThumbnail);
videoRouter.get('/:id', requireOwned(Video), async (request, response) => {
  const video = response.locals.resource;
  const permission = await PermissionRecord.findOne({ videoId: video._id, userId: request.user._id });
  response.json({ video, permission });
});

const waveformQuery = z.strictObject({
  start: z.coerce.number().finite().min(0).optional(),
  end: z.coerce.number().finite().positive().optional(),
  buckets: z.coerce.number().int().min(1).max(4000).default(400),
});

const filmstripQuery = z.strictObject({
  start: z.coerce.number().finite().min(0),
  end: z.coerce.number().finite().positive(),
  count: z.coerce.number().int().min(1).max(24).default(8),
});

for (const [name, schema, read] of [['waveform', waveformQuery, getVideoWaveform], ['filmstrip', filmstripQuery, getVideoFilmstrip]]) {
videoRouter.get('/:id/' + name, requireOwned(Video), async (request, response) => {
  const query = parse(schema, request.query);
  const controller = new AbortController();
  const abort = () => controller.abort();
  response.once('close', abort);
  try {
    const media = await read(response.locals.resource, query, controller.signal);
    if (controller.signal.aborted || response.destroyed || response.writableEnded) return;
    response.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' }).json(media);
  } catch (error) {
    if ((error?.name === 'AbortError' || error?.code === 'ABORT_ERR') && controller.signal.aborted) {
      if (!response.headersSent && !response.destroyed && !response.writableEnded) {
        response.status(499).end();
      }
      return;
    }
    throw error;
  } finally {
    response.off('close', abort);
  }
});
}

videoRouter.post('/:id/permission', requireOwned(Video), async (request, response) => {
  const input = parse(permissionFields, request.body);
  const video = response.locals.resource;
  if (video.status === 'deleting') {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Video deletion is in progress');
  }
  await AuditLog.create({userId:request.user._id,entity:'video',entityId:video._id,
    action:'permission.change_requested',meta:{type:input.type}});
  const permission = await PermissionRecord.findOneAndUpdate(
    { videoId: video._id, userId: request.user._id },
    { ...input, userId: request.user._id, videoId: video._id,
      attestedAt: new Date(), attestedBy: request.user._id },
    { upsert: true, returnDocument: 'after', runValidators: true },
  );
  await Video.updateOne({ _id: video._id, userId: request.user._id },
    { $set: { permissionId: permission._id } });
  response.json({ permission });
});

videoRouter.delete('/:id', async (request, response) => {
  await deleteVideoForUser(request.user._id, request.params.id,
    { removeFile: removeQuarantine, moveFile: renameFile });
  response.status(204).end();
});
return videoRouter;
}

export const videoRouter = createVideoRouter();
