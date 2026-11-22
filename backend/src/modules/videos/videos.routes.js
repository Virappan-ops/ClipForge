import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import multer from 'multer';
import { z } from 'zod';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { Video, PermissionRecord, VideoDeletionJournal, IngestOutbox } from '../../models/media.js';
import { AuditLog } from '../../models/operations.js';
import { HttpError } from '../../utils/httpError.js';
import { upload, probeVideo, removeStoredFile, removeQuarantinedFile,
  releaseActiveUpload } from './videos.storage.js';
import { deleteVideoForUser } from './videos.delete.js';
import { createIngestOutbox } from '../../jobs/ingestOutbox.js';
import { requireStreamAuth, streamVideoProxy } from './videos.stream.js';

export function createVideoRouter({ uploadMiddleware = upload, unlinkFile, renameFile } = {}) {
const videoRouter = Router();
const removeQuarantine = unlinkFile ? (filePath, operationId) =>
  removeQuarantinedFile(filePath, operationId, { unlinkFile }) : removeQuarantinedFile;
videoRouter.get('/:id/stream', requireStreamAuth, requireOwned(Video), streamVideoProxy);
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
const listFields = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(200).optional(),
  status: z.string().trim().max(40).optional(),
  creator: z.string().trim().max(200).optional(),
  game: z.string().trim().max(100).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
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
  const [videos, total, usage] = await Promise.all([
    Video.find(filter).sort({ createdAt: -1 }).skip((input.page - 1) * input.limit).limit(input.limit).lean(),
    Video.countDocuments(filter),
    Video.aggregate([{ $match: { userId: request.user._id } }, { $group: { _id: null, bytes: { $sum: '$meta.size' } } }]),
  ]);
  response.json({ videos, page: input.page, limit: input.limit, total, storageBytes: usage[0]?.bytes || 0 });
});

videoRouter.post('/', (request, response, next) => {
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
  const userId = request.user._id;
  let journal;
  try {
    const input = parse(uploadFields, request.body);
    const meta = await probeVideo(request.file.path, request.file.size);
    const videoId = new mongoose.Types.ObjectId();
    const permissionId = new mongoose.Types.ObjectId();
    const videoFields = {
      _id: videoId, userId, title: input.title, game: input.game,
      sourceType: 'upload', filePath: request.file.path, creatorName: input.creatorName,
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
      filePaths: [request.file.path], stage: 'prepared' });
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
      await removeStoredFile(request.file.path);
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
      await removeStoredFile(request.file.path);
      await VideoDeletionJournal.deleteOne(key);
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Upload rollback needs recovery',
        { cause: rollbackError });
    }
    throw error;
  } finally {
    releaseActiveUpload(request.file.path);
  }
});

videoRouter.get('/:id', requireOwned(Video), async (request, response) => {
  const video = response.locals.resource;
  const permission = await PermissionRecord.findOne({ videoId: video._id, userId: request.user._id });
  response.json({ video, permission });
});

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
