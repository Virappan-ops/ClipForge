import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rmdir } from 'node:fs/promises';
import path from 'node:path';
import mongoose from 'mongoose';
import { PermissionRecord, Video, VideoDeletionJournal } from '../../models/media.js';
import { HttpError } from '../../utils/httpError.js';
import { assertStoredPath, assertQuarantinePath, quarantinePath,
  quarantineRoot, removeQuarantinedFile } from './videos.storage.js';
import { hasAnyVideoReference, hasOtherVideoReference, loadVideoUsageMap } from './videos.references.js';
import { claimVideoLease, heartbeatVideoLease, releaseVideoLease } from '../../jobs/videoLease.js';
import { withAccount } from '../../services/accountLifecycle.js';
import { assertNoOutstandingAnalysis, cleanupVideoAnalysis } from '../analysis/analysis.cleanup.js';
import { invalidateVideoTimelineCache } from './videos.timelineMedia.js';
import { clearIngestDeliveries } from '../../jobs/ingestOutbox.js';

const maxFailures = 5;
const leaseMs = 15000;
const heartbeatMs = 3000;
const localOwners = new Map();

function scope(userId, videoId) { return { userId, videoId }; }
function leaseScope(journal, token) {
  return { _id: journal._id, userId: journal.userId, videoId: journal.videoId,
    leaseToken: token };
}
function missing() { return new HttpError(404, 'NOT_FOUND', 'Resource not found'); }
function busy() { return new HttpError(409, 'DELETE_IN_PROGRESS', 'Video deletion is in progress'); }
function needsRecovery() { return new HttpError(409, 'NEEDS_RECOVERY', 'Video deletion needs offline recovery'); }
function isLeaseLoss(error) { return error instanceof HttpError && error.code === 'DELETE_IN_PROGRESS'; }

async function existsRegular(filePath) {
  try {
    const result = await lstat(filePath);
    if (!result.isFile()) throw new Error('Stored media is not a regular file');
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function ensureQuarantineDirectory(filePath) {
  await mkdir(quarantineRoot, { recursive: true });
  const rootInfo = await lstat(quarantineRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    throw new Error('Invalid quarantine root');
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  const operationInfo = await lstat(path.dirname(filePath));
  if (!operationInfo.isDirectory() || operationInfo.isSymbolicLink()) {
    throw new Error('Invalid operation quarantine');
  }
}

function manifestFor(journal) {
  const files = journal.quarantineFiles?.length ? journal.quarantineFiles :
    journal.filePaths.map((original) => ({ original,
      quarantine: quarantinePath(original, journal.operationId) }));
  if (files.length !== journal.filePaths.length ||
      files.some((file) => !journal.filePaths.includes(file.original))) {
    throw new Error('Incomplete quarantine manifest');
  }
  for (const file of files) {
    assertStoredPath(file.original);
    assertQuarantinePath(file.quarantine, journal.operationId);
    if (file.quarantine !== quarantinePath(file.original, journal.operationId)) {
      throw new Error('Invalid quarantine manifest');
    }
  }
  if (new Set(files.map((file) => file.original)).size !== files.length) {
    throw new Error('Duplicate file in quarantine manifest');
  }
  return files;
}

async function quarantineFiles(files, videoId, verifyOwner, moveFile) {
  for (const file of files) {
    await verifyOwner();
    if (await hasOtherVideoReference(file.original, videoId)) {
      throw new HttpError(409, 'SHARED_MEDIA_FILE', 'Stored file is referenced by another video');
    }
    const original = await existsRegular(file.original);
    const quarantined = await existsRegular(file.quarantine);
    if (original && quarantined) throw new Error('Both original and quarantine file exist');
    if (!original && !quarantined) throw new Error('Stored media is missing');
    if (original) {
      await ensureQuarantineDirectory(file.quarantine);
      await moveFile(file.original, file.quarantine);
    }
    if (!await existsRegular(file.quarantine) || await existsRegular(file.original)) {
      throw new Error('Quarantine move was not confirmed');
    }
  }
}

async function restoreFiles(files, verifyOwner, moveFile) {
  for (const file of files) {
    await verifyOwner();
    const original = await existsRegular(file.original);
    const quarantined = await existsRegular(file.quarantine);
    if (original && quarantined) throw new Error('Both original and quarantine file exist');
    if (!original && !quarantined) throw new Error('Stored media is missing during restore');
    if (quarantined) await moveFile(file.quarantine, file.original);
    if (!await existsRegular(file.original) || await existsRegular(file.quarantine)) {
      throw new Error('File restore was not confirmed');
    }
  }
}

async function purgeFiles(files, verifyOwner, removeFile) {
  for (const file of files) {
    await verifyOwner();
    if (await hasAnyVideoReference(file.original)) {
      throw new Error('Quarantine file is still referenced by a Video');
    }
    if (await existsRegular(file.original)) throw new Error('Original file reappeared during purge');
    if (await existsRegular(file.quarantine)) await removeFile(file.quarantine);
    if (await existsRegular(file.quarantine)) throw new Error('Quarantine purge was not confirmed');
  }
}

async function renew(journal, token) {
  const result = await VideoDeletionJournal.updateOne(leaseScope(journal, token),
    { $set: { leaseUntil: new Date(Date.now() + leaseMs) } });
  if (result.matchedCount !== 1) throw busy();
}

async function advance(journal, token, stage) {
  const result = await VideoDeletionJournal.updateOne(leaseScope(journal, token),
    { $set: { stage, leaseUntil: new Date(Date.now() + leaseMs) } });
  if (result.matchedCount !== 1) throw busy();
}

async function restoreVideo(journal, status, verifyOwner) {
  const snapshot = journal.videoSnapshot;
  if (String(snapshot._id) !== String(journal.videoId) ||
      String(snapshot.userId) !== String(journal.userId)) throw new Error('Invalid video snapshot owner');
  const { createdAt, updatedAt, ...restorable } = snapshot;
  void createdAt;
  void updatedAt;
  await verifyOwner();
  await Video.updateOne({ _id: journal.videoId, userId: journal.userId },
    { $setOnInsert: { ...restorable, status } }, { upsert: true });
  await verifyOwner();
  await Video.updateOne({ _id: journal.videoId, userId: journal.userId }, { $set: { status } });
}

async function restorePermissions(journal, verifyOwner) {
  const expected = new Set(journal.permissionSnapshots.map((item) => String(item._id)));
  const existing = await PermissionRecord.find(scope(journal.userId, journal.videoId)).lean();
  if (existing.some((item) => !expected.has(String(item._id)))) {
    throw new Error('Unexpected permission record; administrator review required');
  }
  const existingIds = new Set(existing.map((item) => String(item._id)));
  const missing = [];
  for (const snapshot of journal.permissionSnapshots) {
    if (String(snapshot.userId) !== String(journal.userId) ||
        String(snapshot.videoId) !== String(journal.videoId)) {
      throw new Error('Invalid permission snapshot owner');
    }
    if (!existingIds.has(String(snapshot._id))) missing.push(snapshot);
  }
  if (missing.length) {
    await verifyOwner();
    await PermissionRecord.insertMany(missing, { ordered: true });
  }
}

async function recordFailure(journal, token, error) {
  const updated = await VideoDeletionJournal.findOneAndUpdate(leaseScope(journal, token),
    { $inc: { attempts: 1 }, $set: { lastError: String(error?.message || 'Deletion failed').slice(0, 500) },
      $unset: { attemptToken: 1 } }, { returnDocument: 'after' });
  if (!updated) throw busy();
  if (updated.attempts >= maxFailures) {
    const result = await VideoDeletionJournal.updateOne(leaseScope(journal, token),
      { $set: { stage: 'needs_review' } });
    if (result.matchedCount !== 1) throw busy();
  }
  const released = await VideoDeletionJournal.updateOne(leaseScope(journal, token),
    { $set: { leaseUntil: new Date(0) } });
  if (released.matchedCount !== 1) throw busy();
}

export async function deleteVideoForUser(userId, videoId, {
  moveFile = rename, removeFile = removeQuarantinedFile,
} = {}) {
  return withAccount(userId, 'video-delete', async () => {
    if (!mongoose.isValidObjectId(videoId)) throw missing();
    invalidateVideoTimelineCache(userId, videoId);
    const operationLease = await claimVideoLease(userId, videoId, 'delete');
    const operationHeartbeat = heartbeatVideoLease(operationLease);
    try {
      return await deleteWithOperationLease(userId, videoId, { moveFile, removeFile }, operationHeartbeat);
    } finally {
      await operationHeartbeat.stop();
      await releaseVideoLease(operationLease);
    }
  });
}

async function deleteWithOperationLease(userId, videoId, { moveFile, removeFile }, operationHeartbeat) {
  await VideoDeletionJournal.collection.createIndex({ userId: 1, videoId: 1 }, { unique: true });
  const key = scope(userId, videoId);
  const ownerKey = `${String(userId)}:${String(videoId)}`;
  let journal = await VideoDeletionJournal.findOne(key);
  let owner = localOwners.get(ownerKey);
  if (!journal) {
    await operationHeartbeat.verify();
    await assertNoOutstandingAnalysis(key);
    const { usageByVideoId, activeRender } = await loadVideoUsageMap(userId, [String(videoId)]);
    const projects = usageByVideoId.get(String(videoId)) ?? [];
    if (projects.length > 0) {
      throw new HttpError(409, 'VIDEO_IN_USE', 'Remove this video from your timeline edits before deleting the file.', { projects });
    }
    if (activeRender) {
      throw new HttpError(409, 'RENDER_IN_PROGRESS', 'Wait for the active export to finish before deleting this video.');
    }
    const video = await Video.findOne({ _id: videoId, userId });
    if (!video) throw missing();
    const permissions = await PermissionRecord.find(key).lean();
    const filePaths = [video.filePath, video.proxyPath, video.thumbPath,
      ...(video.stripPaths || []), video.audioPath].filter(Boolean);
    filePaths.forEach(assertStoredPath);
    for (const filePath of filePaths) {
      if (await hasOtherVideoReference(filePath, videoId)) {
        throw new HttpError(409, 'SHARED_MEDIA_FILE', 'Stored file is referenced by another video');
      }
    }
    const token = randomUUID();
    const operationId = randomUUID();
    const quarantineFiles = filePaths.map((original) => ({ original,
      quarantine: quarantinePath(original, operationId) }));
    try {
      // The unique { userId, videoId } index makes this insert the initial atomic claim.
      journal = await VideoDeletionJournal.create({ ...key, operationId, operationType: 'delete',
        videoSnapshot: video.toObject(), permissionSnapshots: permissions, filePaths, quarantineFiles,
        stage: 'prepared', attempts: 0, leaseToken: token,
        leaseUntil: new Date(Date.now() + leaseMs) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      journal = await VideoDeletionJournal.findOne(key);
      if (!journal) throw error;
      throw journal.leaseUntil > new Date() ? busy() : needsRecovery();
    }
    owner = { token, processing: true };
    localOwners.set(ownerKey, owner);
  } else {
    if (journal.operationType !== 'delete' || journal.stage === 'needs_review' ||
        journal.attempts >= maxFailures) throw needsRecovery();
    if (!owner || owner.token !== journal.leaseToken) {
      throw journal.leaseUntil > new Date() ? busy() : needsRecovery();
    }
    if (owner.processing) throw busy();
    journal.filePaths.forEach(assertStoredPath);
    owner.processing = true;
    let claimed;
    try {
      claimed = await VideoDeletionJournal.findOneAndUpdate({ ...key,
        _id: journal._id, leaseToken: owner.token, stage: { $ne: 'needs_review' },
        attempts: { $lt: maxFailures } },
      { $set: { leaseUntil: new Date(Date.now() + leaseMs) } },
      { returnDocument: 'after' });
    } catch (error) {
      owner.processing = false;
      throw error;
    }
    if (!claimed) { owner.processing = false; throw needsRecovery(); }
    journal = claimed;
  }
  const files = manifestFor(journal);
  const token = owner.token;
  let heartbeatError;
  let heartbeatTask = Promise.resolve();
  let heartbeatActive = true;
  const heartbeat = setInterval(() => {
    if (!heartbeatActive) return;
    heartbeatTask = heartbeatTask.then(() => renew(journal, token))
      .catch((error) => { heartbeatError = error; });
  }, heartbeatMs);
  heartbeat.unref();
  const stopHeartbeat = async () => {
    heartbeatActive = false;
    clearInterval(heartbeat);
    await heartbeatTask;
  };
  const verifyOwner = async () => {
    if (heartbeatError) throw heartbeatError;
    await operationHeartbeat.verify();
    await renew(journal, token);
  };
  let completed = false;
  try {
    if (journal.attemptToken) {
      const reconciled = await VideoDeletionJournal.findOneAndUpdate(leaseScope(journal, token),
        { $inc: { attempts: 1 }, $unset: { attemptToken: 1 },
          $set: { lastError: 'Prior deletion attempt did not complete' } },
        { returnDocument: 'after' });
      if (!reconciled) throw busy();
      journal = reconciled;
      if (journal.attempts >= maxFailures) {
        await VideoDeletionJournal.updateOne(leaseScope(journal, token),
          { $set: { stage: 'needs_review', leaseUntil: new Date(0) } });
        throw needsRecovery();
      }
    }

    const started = await VideoDeletionJournal.updateOne(leaseScope(journal, token),
      { $set: { attemptToken: randomUUID(), leaseUntil: new Date(Date.now() + leaseMs) } });
    if (started.matchedCount !== 1) throw busy();

    let databaseDeleted = journal.stage === 'purging' || journal.stage === 'files_deleted';
    try {
      if (!databaseDeleted) {
        await quarantineFiles(files, videoId, verifyOwner, moveFile);
        await advance(journal, token, 'quarantined');
        await verifyOwner();
        await Video.updateOne({ _id: videoId, userId }, { $set: { status: 'deleting' } });
        await verifyOwner();
        await PermissionRecord.deleteMany(key);
        await advance(journal, token, 'permissions_deleted');
        await verifyOwner();
        await Video.deleteOne({ _id: videoId, userId });
        await advance(journal, token, 'video_deleted');
        if (await Video.exists({ _id: videoId, userId }) ||
            await PermissionRecord.exists(key)) throw new Error('Database deletion was not confirmed');
        await advance(journal, token, 'purging');
        databaseDeleted = true;
      }
      if (await Video.exists({ _id: videoId, userId }) ||
          await PermissionRecord.exists(key)) throw new Error('Database records remain during purge');
      await clearIngestDeliveries(key, verifyOwner);
      await purgeFiles(files, verifyOwner, (filePath) => removeFile(filePath, journal.operationId));
      await advance(journal, token, 'files_deleted');
      if (files.length) {
        try { await rmdir(path.dirname(files[0].quarantine)); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      await cleanupVideoAnalysis(key, verifyOwner);
      await stopHeartbeat();
      await verifyOwner();
      const removed = await VideoDeletionJournal.deleteOne(leaseScope(journal, token));
      if (removed.deletedCount !== 1) throw busy();
      completed = true;
    } catch (error) {
      if (isLeaseLoss(error)) throw error;
      let failure = error;
      await verifyOwner();
      if (!databaseDeleted) {
        try {
          await restoreFiles(files, verifyOwner, moveFile);
          await restoreVideo(journal, journal.videoSnapshot.status, verifyOwner);
          await restorePermissions(journal, verifyOwner);
        } catch (compensationError) {
          if (isLeaseLoss(compensationError)) throw compensationError;
          failure = new AggregateError([error, compensationError], 'Deletion and recovery failed');
          await verifyOwner();
          try {
            await Video.updateOne({ _id: videoId, userId }, { $set: { status: 'deleting' } });
          } catch (statusError) {
            failure = new AggregateError([failure, statusError], 'Deletion status could not be restored');
          }
        }
      }
      await stopHeartbeat();
      await verifyOwner();
      try { await recordFailure(journal, token, failure); } catch (recordError) {
        if (isLeaseLoss(recordError)) throw recordError;
        failure = new AggregateError([failure, recordError], 'Deletion failure could not be recorded');
      }
      throw failure;
    }
  } finally {
    await stopHeartbeat();
    if (completed) localOwners.delete(ownerKey);
    else owner.processing = false;
  }
}
