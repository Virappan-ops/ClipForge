import { randomUUID } from 'node:crypto';
import { lstat, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import { User } from '../../models/user.js';
import { RefreshSession } from '../../models/refreshSession.js';
import {
  AnalysisRun,
  IngestOutbox,
  Moment,
  PermissionRecord,
  Scene,
  SignalSet,
  Transcript,
  Video,
  VideoDeletionJournal,
  VideoLease,
} from '../../models/media.js';
import { Asset, Edit, GenerationBatch, Short } from '../../models/shorts.js';
import { BrandKit, CaptionPreset, ThumbnailTemplate } from '../../models/brand.js';
import { Metric, Post, SocialAccount } from '../../models/social.js';
import { AccountDeletionEvidence, AuditLog, Job } from '../../models/operations.js';
import { beginDeletion } from '../../services/accountLifecycle.js';
import { clearAnalysisDeliveries } from '../../jobs/analysisOutbox.js';
import { clearIngestDeliveries } from '../../jobs/ingestOutbox.js';
import { mediaRoot } from '../videos/videos.storage.js';
import { tokenCrypto } from '../social/tokenCrypto.js';
import { revokeToken } from '../social/youtube.oauth.js';
import { verifyGoogleIdentity } from './google.js';
import { HttpError } from '../../utils/httpError.js';

const uuidRegex = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const objectIdHex = /^[a-f0-9]{24}$/;
const uploadFileRegex = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:mp4|mov|mkv|webm|mp3|wav|m4a|aac|ogg|flac)$/i;
const derivedArtifactRegex = /^([a-f0-9]{24})-[a-f0-9]{16}-(?:thumb|strip-[1-5]|proxy|audio)\.(?:jpg|mp4|wav)$/;
const avatarFilenameRegex = /^([a-f0-9]{24})-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.png$/;
const allowedManifestKeys = new Set(['version', 'storage', 'videoIds', 'assetIds', 'mediaNames', 'renderTargets', 'avatarKeys']);

function normalizePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertInsideDir(filePath, dirPath, label) {
  if (typeof filePath !== 'string' || !filePath) throw new Error(`Invalid ${label} path`);
  if (path.dirname(path.resolve(filePath)) !== path.resolve(dirPath)) {
    throw new Error(`Refusing ${label} outside managed storage`);
  }
}

async function assertCanonicalDir(dirPath) {
  const resolved = path.resolve(dirPath);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Storage path is not a regular directory');
  }
  const actual = await realpath(resolved);
  if (path.relative(resolved, actual) !== '') {
    throw new Error('Unsafe storage directory');
  }
}

async function canonicalizeStorageDir(dirPath, { allowMissing = false } = {}) {
  try {
    await assertCanonicalDir(dirPath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' && allowMissing) return false;
    throw error;
  }
}

async function unlinkContainedRegularFile(filePath, expectedDir, unlinkFile = unlink) {
  assertInsideDir(filePath, expectedDir, 'file');
  // Verify the storage directory itself outside the file-level ENOENT handler so an
  // unavailable storage root is never mistaken for an already-deleted file.
  await assertCanonicalDir(expectedDir);
  try {
    const resolved = path.resolve(filePath);
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw new Error('Refusing unsafe or hardlinked file');
    }
    await unlinkFile(resolved);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function unlinkContainedRenderFile(filePath, shortRenderDir, trustedRenderDir, ownerId, unlinkFile = unlink) {
  await assertCanonicalDir(trustedRenderDir);
  const ownerRenderDir = path.join(path.resolve(trustedRenderDir), ownerId);
  assertInsideDir(shortRenderDir, ownerRenderDir, 'render directory');
  assertInsideDir(filePath, shortRenderDir, 'render file');
  try {
    await assertCanonicalDir(ownerRenderDir);
    await assertCanonicalDir(shortRenderDir);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  try {
    const resolved = path.resolve(filePath);
    const info = await lstat(resolved);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw new Error('Refusing unsafe or hardlinked file');
    }
    await unlinkFile(resolved);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function removeEmptyDir(dirPath, removeDir = rmdir) {
  try {
    await assertCanonicalDir(dirPath);
    await removeDir(path.resolve(dirPath));
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function hasRemainingMediaReference(filePath, excludedUserId) {
  const target = normalizePath(filePath);
  for await (const video of Video.find({ userId: { $ne: excludedUserId } })
    .select('filePath proxyPath thumbPath stripPaths audioPath')
    .lean()
    .cursor()) {
    for (const candidate of [
      video.filePath,
      video.proxyPath,
      video.thumbPath,
      ...(video.stripPaths || []),
      video.audioPath,
    ]) {
      if (candidate && normalizePath(candidate) === target) return true;
    }
  }
  for await (const asset of Asset.find({ userId: { $ne: excludedUserId } })
    .select('path audioPath')
    .lean()
    .cursor()) {
    for (const candidate of [asset.path, asset.audioPath]) {
      if (candidate && normalizePath(candidate) === target) return true;
    }
  }
  for await (const journal of VideoDeletionJournal.find({})
    .select('filePaths quarantineFiles')
    .lean()
    .cursor()) {
    const candidates = [
      ...(journal.filePaths || []),
      ...(journal.quarantineFiles || []).map(item => item.original),
    ];
    for (const candidate of candidates) {
      if (candidate && normalizePath(candidate) === target) return true;
    }
  }
  for await (const asset of Asset.find({ userId: { $ne: excludedUserId } })
    .select('path audioPath')
    .lean()
    .cursor()) {
    for (const candidate of [asset.path, asset.audioPath]) {
      if (candidate && normalizePath(candidate) === target) return true;
    }
  }
  const baseName = path.basename(path.resolve(filePath));
  if (await User.exists({
    _id: { $ne: excludedUserId },
    accountOperations: { $elemMatch: { kind: 'upload', $or: [{file:baseName},{derivedFile:baseName}] } },
  })) {
    return true;
  }
  if (await AccountDeletionEvidence.exists({
    userId: { $ne: excludedUserId },
    mediaNames: baseName,
    'storage.mediaDir': normalizePath(path.dirname(path.resolve(filePath))),
  })) {
    return true;
  }
  return false;
}

async function checkBlockingConditions(userId) {
  if (await Video.exists({ userId, sourceAdmission: { $exists: true } })) {
    throw new HttpError(409, 'ACCOUNT_RECOVERY_REQUIRED', 'An unresolved source admission requires offline recovery');
  }
  if (await VideoLease.exists({ userId })) {
    throw new HttpError(409, 'ACCOUNT_BUSY', 'A media operation is currently running on this account. Try again shortly.');
  }
  if (await VideoDeletionJournal.exists({ userId })) {
    throw new HttpError(409, 'ACCOUNT_RECOVERY_REQUIRED', 'An unresolved video recovery journal exists on this account.');
  }
  if (await AnalysisRun.exists({
    userId,
    $or: [
      { submitting: true },
      { engineJobId: { $exists: true }, engineCompleted: { $ne: true } },
      { status: 'needs_review' },
    ],
  })) {
    throw new HttpError(409, 'ACCOUNT_RECOVERY_REQUIRED', 'An unresolved AI analysis job or checkpoint exists on this account.');
  }
  if (await Post.exists({
    userId,
    $or: [
      { status: { $in: ['uploading', 'publishing', 'needs_review'] } },
      { sessionStarting: true },
      { claim: { $type: 'string' } },
    ],
  })) {
    throw new HttpError(409, 'ACCOUNT_RECOVERY_REQUIRED', 'An uncertain or in-progress YouTube publishing operation exists on this account.');
  }
  if (await Short.exists({
    userId,
    $or: [
      { status: { $in: ['rendering', 'cancelling'] } },
      { 'retiredTokens.0': { $exists: true } },
      { exportStartToken: { $exists: true } },
      { editSave: { $exists: true } },
      { 'publishingClaims.0': { $exists: true } },
      { status: 'deleting' },
    ],
  })) {
    throw new HttpError(409, 'ACCOUNT_BUSY', 'A Short render or draft save recovery is in progress. Try again shortly.');
  }
}

async function verifyRecentIdentity(user, input, { verifyGoogle, consumeNonce } = {}) {
  if (input?.confirm !== true) {
    throw new HttpError(400, 'CONFIRMATION_REQUIRED', 'Confirm account deletion');
  }
  if (user.googleSubject) {
    if (typeof input.credential !== 'string' || !input.credential) {
      throw new HttpError(401, 'REAUTH_REQUIRED', 'Verify with your Google account to delete this account');
    }
    const verified = await verifyGoogleIdentity(input.credential, input.googleChallenge, verifyGoogle, consumeNonce);
    if (verified.sub !== user.googleSubject) {
      throw new HttpError(403, 'IDENTITY_MISMATCH', 'Google verification did not match this account');
    }
    return;
  }
  if (typeof input.password !== 'string' || !input.password) {
    throw new HttpError(401, 'REAUTH_REQUIRED', 'Enter your current password to delete this account');
  }
  if (Buffer.byteLength(input.password, 'utf8') > 72 || !user.passwordHash ||
      !(await bcrypt.compare(input.password, user.passwordHash))) {
    throw new HttpError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect');
  }
}

function validateMediaBasename(name, ownedVideoIds) {
  if (typeof name !== 'string' || !name || path.basename(name) !== name || name.includes('..')) {
    throw new Error('Invalid media artifact identifier in deletion manifest');
  }
  if (uploadFileRegex.test(name)) return name;
  const derived = derivedArtifactRegex.exec(name);
  if (derived && ownedVideoIds.has(derived[1])) return name;
  throw new Error('Unauthorized or malformed media artifact in deletion manifest');
}

function validateRenderTarget(target) {
  if (!isPlainObject(target)) throw new Error('Malformed render target in deletion manifest');
  const keys = Object.keys(target);
  if (keys.length !== 2 || !keys.includes('shortId') || !keys.includes('attemptToken')) {
    throw new Error('Untrusted render target fields in deletion manifest');
  }
  if (typeof target.shortId !== 'string' || !objectIdHex.test(target.shortId) ||
      typeof target.attemptToken !== 'string' || !uuidRegex.test(target.attemptToken)) {
    throw new Error('Invalid render target identity in deletion manifest');
  }
  return { shortId: target.shortId, attemptToken: target.attemptToken };
}

function validateAvatarKey(key) {
  if (typeof key !== 'string' || !uuidRegex.test(key)) {
    throw new Error('Invalid avatar identifier in deletion manifest');
  }
  return key;
}

async function buildAndValidateManifest(ownerId, user, videos, shorts, assets, existingEvidence, {
  resolvedMediaDir,
  resolvedRenderDir,
  resolvedAvatarDir,
}) {
  if (!objectIdHex.test(ownerId)) throw new Error('Invalid account owner identity');
  const expectedStorage = {
    mediaDir: normalizePath(resolvedMediaDir),
    renderDir: normalizePath(resolvedRenderDir),
    avatarDir: normalizePath(resolvedAvatarDir),
  };

  // Authoritative ownership set derived ONLY from live owned DB records and/or independent
  // AccountDeletionEvidence recorded before DB rows were deleted.
  const provenVideoIds = new Set(videos.map(v => String(v._id)));
  const audioAssets = (assets || []).filter(a => ['audio', 'sfx'].includes(a?.kind));
  const provenAssetIds = new Set(audioAssets.map(a => String(a._id)));
  const provenMediaNames = new Set();
  const provenRenderTargets = new Map();
  const provenAvatarKeys = new Set();

  if (existingEvidence !== null) {
    if (!isPlainObject(existingEvidence.storage) ||
        existingEvidence.storage.mediaDir !== expectedStorage.mediaDir ||
        existingEvidence.storage.renderDir !== expectedStorage.renderDir ||
        existingEvidence.storage.avatarDir !== expectedStorage.avatarDir) {
      throw new Error('Deletion ownership evidence storage root mismatch');
    }
    if (!Array.isArray(existingEvidence.videoIds) || !Array.isArray(existingEvidence.mediaNames) ||
        !Array.isArray(existingEvidence.renderTargets) || !Array.isArray(existingEvidence.avatarKeys)) {
      throw new Error('Incomplete deletion ownership evidence');
    }
    for (const vid of existingEvidence.videoIds) {
      if (typeof vid !== 'string' || !objectIdHex.test(vid)) {
        throw new Error('Invalid video identity in ownership evidence');
      }
      provenVideoIds.add(vid);
    }
    if (Array.isArray(existingEvidence.assetIds)) {
      for (const aid of existingEvidence.assetIds) {
        if (typeof aid !== 'string' || !objectIdHex.test(aid)) {
          throw new Error('Invalid asset identity in ownership evidence');
        }
        provenAssetIds.add(aid);
      }
    }
    const validDerivedIds = new Set([...provenVideoIds, ...provenAssetIds]);
    for (const name of existingEvidence.mediaNames) {
      provenMediaNames.add(validateMediaBasename(name, validDerivedIds));
    }
    for (const rawTarget of existingEvidence.renderTargets) {
      const target = validateRenderTarget({
        shortId: rawTarget?.shortId,
        attemptToken: rawTarget?.attemptToken,
      });
      provenRenderTargets.set(`${target.shortId}:${target.attemptToken}`, target);
    }
    for (const key of existingEvidence.avatarKeys) {
      provenAvatarKeys.add(validateAvatarKey(key));
    }
  }

  const allDerivedIds = new Set([...provenVideoIds, ...provenAssetIds]);
  for (const video of videos) {
    const paths = [
      video.filePath,
      video.proxyPath,
      video.thumbPath,
      ...(video.stripPaths || []),
      video.audioPath,
    ].filter(Boolean);
    for (const filePath of paths) {
      assertInsideDir(filePath, resolvedMediaDir, 'media');
      provenMediaNames.add(validateMediaBasename(path.basename(path.resolve(filePath)), allDerivedIds));
    }
  }
  for (const asset of audioAssets) {
    for (const filePath of [asset.path, asset.audioPath].filter(Boolean)) {
      assertInsideDir(filePath, resolvedMediaDir, 'media');
      provenMediaNames.add(validateMediaBasename(path.basename(path.resolve(filePath)), allDerivedIds));
    }
  }

  for (const short of shorts) {
    const shortId = String(short._id);
    if (!objectIdHex.test(shortId)) throw new Error('Invalid short identity');
    const shortRenderDir = path.join(resolvedRenderDir, ownerId, shortId);
    if (short.attemptToken !== undefined && short.attemptToken !== null) {
      if (typeof short.attemptToken !== 'string' || !uuidRegex.test(short.attemptToken)) {
        throw new Error('Invalid short attempt token');
      }
      if (short.renderPath) {
        const expectedRender = path.join(shortRenderDir, `${short.attemptToken}.mp4`);
        if (path.resolve(short.renderPath) !== path.resolve(expectedRender)) {
          throw new Error('Short renderPath outside canonical owner location');
        }
      }
      provenRenderTargets.set(`${shortId}:${short.attemptToken}`, { shortId, attemptToken: short.attemptToken });
    } else if (short.renderPath) {
      assertInsideDir(short.renderPath, shortRenderDir, 'render');
      const base = path.basename(path.resolve(short.renderPath));
      const match = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.mp4$/i.exec(base);
      if (!match) throw new Error('Invalid short render filename');
      provenRenderTargets.set(`${shortId}:${match[1]}`, { shortId, attemptToken: match[1] });
    }
  }

  if (user.customAvatar !== undefined && user.customAvatar !== null && user.customAvatar !== '') {
    provenAvatarKeys.add(validateAvatarKey(user.customAvatar));
  }

  // Verify managed storage and scan owner-bound avatar filenames BEFORE trusting/validating any manifest
  await canonicalizeStorageDir(path.dirname(resolvedMediaDir), { allowMissing: false });
  await canonicalizeStorageDir(resolvedMediaDir, { allowMissing: provenMediaNames.size === 0 });
  await canonicalizeStorageDir(resolvedRenderDir, { allowMissing: provenRenderTargets.size === 0 });
  const avatarDirReady = await canonicalizeStorageDir(resolvedAvatarDir, {
    allowMissing: provenAvatarKeys.size === 0,
  });
  if (avatarDirReady) {
    const entries = await readdir(resolvedAvatarDir);
    for (const entryName of entries) {
      const match = avatarFilenameRegex.exec(entryName);
      if (match && match[1] === ownerId) {
        provenAvatarKeys.add(match[2]);
      }
    }
  }

  let ownedVideoIds = provenVideoIds;
  let ownedAssetIds = provenAssetIds;
  let mediaNameSet = provenMediaNames;
  let renderTargetMap = provenRenderTargets;
  let avatarKeySet = provenAvatarKeys;

  if (user.deletionManifest !== undefined) {
    if (!existingEvidence) {
      throw new Error('Missing independent ownership evidence for deletion manifest');
    }
    const saved = user.deletionManifest;
    if (!isPlainObject(saved)) throw new Error('Corrupted deletion manifest');
    for (const key of Object.keys(saved)) {
      if (!allowedManifestKeys.has(key)) {
        throw new Error(`Untrusted field in deletion manifest: ${key}`);
      }
    }
    if (saved.version !== 2) throw new Error('Unsupported deletion manifest version');
    if (!isPlainObject(saved.storage) ||
        saved.storage.mediaDir !== expectedStorage.mediaDir ||
        saved.storage.renderDir !== expectedStorage.renderDir ||
        saved.storage.avatarDir !== expectedStorage.avatarDir) {
      throw new Error('Deletion manifest storage root mismatch');
    }
    if (!Array.isArray(saved.videoIds) || !Array.isArray(saved.mediaNames) ||
        !Array.isArray(saved.renderTargets) || !Array.isArray(saved.avatarKeys)) {
      throw new Error('Incomplete deletion manifest');
    }

    const validatedVideoIds = new Set();
    for (const vid of saved.videoIds) {
      if (typeof vid !== 'string' || !objectIdHex.test(vid) || !provenVideoIds.has(vid)) {
        throw new Error('Unauthorized or unproven video identity in deletion manifest');
      }
      validatedVideoIds.add(vid);
    }
    const validatedAssetIds = new Set();
    if (saved.assetIds !== undefined) {
      if (!Array.isArray(saved.assetIds)) throw new Error('Incomplete deletion manifest');
      for (const aid of saved.assetIds) {
        if (typeof aid !== 'string' || !objectIdHex.test(aid) || !provenAssetIds.has(aid)) {
          throw new Error('Unauthorized or unproven asset identity in deletion manifest');
        }
        validatedAssetIds.add(aid);
      }
    }
    const validDerivedIds = new Set([...provenVideoIds, ...provenAssetIds]);
    const validatedMediaNames = new Set();
    for (const name of saved.mediaNames) {
      const validated = validateMediaBasename(name, validDerivedIds);
      if (!provenMediaNames.has(validated)) {
        throw new Error('Unproven media artifact in deletion manifest');
      }
      validatedMediaNames.add(validated);
    }
    const validatedRenderTargets = new Map();
    for (const rawTarget of saved.renderTargets) {
      const target = validateRenderTarget(rawTarget);
      const targetKey = `${target.shortId}:${target.attemptToken}`;
      if (!provenRenderTargets.has(targetKey)) {
        throw new Error('Unproven render target in deletion manifest');
      }
      validatedRenderTargets.set(targetKey, target);
    }
    const validatedAvatarKeys = new Set();
    for (const key of saved.avatarKeys) {
      const validated = validateAvatarKey(key);
      if (!provenAvatarKeys.has(validated)) {
        throw new Error('Unproven avatar identifier in deletion manifest');
      }
      validatedAvatarKeys.add(validated);
    }

    // Re-check storage availability if saved manifest ended up matching proven sets
    await canonicalizeStorageDir(resolvedMediaDir, { allowMissing: validatedMediaNames.size === 0 });
    await canonicalizeStorageDir(resolvedRenderDir, { allowMissing: validatedRenderTargets.size === 0 });
    await canonicalizeStorageDir(resolvedAvatarDir, { allowMissing: validatedAvatarKeys.size === 0 });

    ownedVideoIds = new Set([...provenVideoIds, ...validatedVideoIds]);
    ownedAssetIds = new Set([...provenAssetIds, ...validatedAssetIds]);
    mediaNameSet = new Set([...provenMediaNames, ...validatedMediaNames]);
    renderTargetMap = new Map([...provenRenderTargets, ...validatedRenderTargets]);
    avatarKeySet = new Set([...provenAvatarKeys, ...validatedAvatarKeys]);
  }

  const mediaNames = [...mediaNameSet].sort();
  const renderTargets = [...renderTargetMap.values()];
  const avatarKeys = [...avatarKeySet].sort();

  const evidencePayload = {
    storage: expectedStorage,
    videoIds: [...ownedVideoIds].sort(),
    ...(ownedAssetIds.size ? { assetIds: [...ownedAssetIds].sort() } : {}),
    mediaNames,
    renderTargets,
    avatarKeys,
  };
  const manifest = {
    version: 2,
    ...evidencePayload,
  };

  const mediaFiles = mediaNames.map(name => path.join(resolvedMediaDir, name));
  const renderEntries = renderTargets.map(({ shortId, attemptToken }) => {
    const shortRenderDir = path.join(resolvedRenderDir, ownerId, shortId);
    return { shortRenderDir, filePath: path.join(shortRenderDir, `${attemptToken}.mp4`) };
  });
  const avatarFiles = avatarKeys.map(key => path.join(resolvedAvatarDir, `${ownerId}-${key}.png`));

  return { evidencePayload, manifest, mediaFiles, renderEntries, avatarFiles };
}

const activeCleanups = new Set();
let resumingAccounts = false;

/**
 * Offline-only lock reconciliation for a crashed deletion cleanup holder.
 * Refuses takeover unless the caller explicitly attests that the previous holder stopped
 * and provides the exact observed lock token.
 */
export async function reconcileStaleDeletionLock(userId, { observedLockToken, previousHolderStopped } = {}) {
  if (!mongoose.isValidObjectId(userId)) throw new Error('Invalid user identity');
  if (typeof observedLockToken !== 'string' || !observedLockToken) {
    throw new Error('Observed deletion lock token is required');
  }
  if (previousHolderStopped !== true) {
    throw new HttpError(
      409,
      'HOLDER_NOT_VERIFIED',
      'Cannot reconcile deletion lock without verifying that the previous holder has stopped',
    );
  }
  const result = await User.updateOne(
    { _id: userId, deletionState: 'deleting', 'deletionLock.token': observedLockToken },
    { $unset: { deletionLock: 1 } },
    { writeConcern: { w: 'majority', j: true } },
  );
  return { reconciled: result.modifiedCount === 1 };
}

/**
 * Durable, idempotent, retry-safe cleanup for a user already marked deletionState='deleting'.
 * Persists a validated, storage-bound manifest before removing DB ownership records and
 * never automatically steals an existing deletionLock.
 */
export async function cleanupDeletingAccount(userId, {
  mediaDir = mediaRoot,
  renderDir,
  avatarDir,
  revoke = revokeToken,
  clearDeliveries = clearAnalysisDeliveries,
  unlinkFile = unlink,
  removeDir = rmdir,
} = {}) {
  const idKey = String(userId);
  if (!mongoose.isValidObjectId(userId) || activeCleanups.has(idKey)) {
    return { deleted: false, skipped: true };
  }
  activeCleanups.add(idKey);
  const resolvedMediaDir = path.resolve(mediaDir);
  const resolvedRenderDir = path.resolve(renderDir ?? path.join(resolvedMediaDir, '..', 'renders'));
  const resolvedAvatarDir = path.resolve(avatarDir ?? path.join(resolvedMediaDir, '..', 'avatars'));
  const lockToken = randomUUID();
  let acquiredLock = false;
  let deleted = false;

  try {
    const now = new Date();
    const user = await User.findOneAndUpdate(
      {
        _id: userId,
        deletionState: 'deleting',
        deletionLock: { $exists: false },
      },
      { $set: { deletionLock: { token: lockToken, startedAt: now, heartbeatAt: now } } },
      { returnDocument: 'after', writeConcern: { w: 'majority', j: true } },
    )
      .select('+accountOperations +deletionState +deletionManifest +deletionLock')
      .lean();
    if (!user) return { deleted: false, skipped: true };
    acquiredLock = true;

    if (user.accountOperations?.length) {
      throw new HttpError(409, 'ACCOUNT_BUSY', 'Cannot clean up account while operation claims remain');
    }
    await checkBlockingConditions(userId);

    const assertStillDeleting = async () => {
      const renewed = await User.findOneAndUpdate(
        { _id: userId, deletionState: 'deleting', 'deletionLock.token': lockToken },
        { $set: { 'deletionLock.heartbeatAt': new Date() } },
        { returnDocument: 'after', writeConcern: { w: 'majority', j: true } },
      )
        .select('_id')
        .lean();
      if (!renewed) {
        throw new Error('Account deletion lock lost during cleanup');
      }
    };

    // 0. Revalidate ownership evidence, manifest, and managed storage BEFORE any destructive DB or OAuth step
    const ownerId = String(userId);
    const videos = await Video.find({ userId }).lean();
    const shorts = await Short.find({ userId }).lean();
    const assets = await Asset.find({ userId, kind: { $in: ['audio', 'sfx'] } }).lean();
    const existingEvidence = await AccountDeletionEvidence.findOne({ userId }).lean();
    const { evidencePayload, manifest, mediaFiles, renderEntries, avatarFiles } = await buildAndValidateManifest(
      ownerId,
      user,
      videos,
      shorts,
      assets,
      existingEvidence,
      { resolvedMediaDir, resolvedRenderDir, resolvedAvatarDir },
    );

    if (!existingEvidence) {
      await AccountDeletionEvidence.create([{ userId, ...evidencePayload }], {
        writeConcern: { w: 'majority', j: true },
      });
    }

    const manifestSaved = await User.updateOne(
      { _id: userId, deletionState: 'deleting', 'deletionLock.token': lockToken },
      { $set: { deletionManifest: manifest, 'deletionLock.heartbeatAt': new Date() } },
      { writeConcern: { w: 'majority', j: true } },
    );
    if (manifestSaved.matchedCount !== 1) throw new Error('Account deletion lock lost during cleanup');

    // 1. Revoke all refresh sessions
    await RefreshSession.deleteMany({ userId });
    if (await RefreshSession.exists({ userId })) throw new Error('RefreshSession cleanup not confirmed');

    // 2. Best-effort revoke OAuth tokens and remove social/analytics records (never remote YouTube videos)
    const accounts = await SocialAccount.find({ userId }).select('+accessTokenEnc +refreshTokenEnc').lean();
    for (const account of accounts) {
      const field = account.refreshTokenEnc ? 'refresh' : 'access';
      const encrypted = account.refreshTokenEnc ?? account.accessTokenEnc;
      if (encrypted) {
        try {
          const plain = tokenCrypto().open(encrypted, String(userId), String(account._id), field);
          await revoke(plain);
        } catch {
          // Local deletion remains durable if external OAuth revocation is unreachable or key unavailable.
        }
      }
    }
    await Metric.deleteMany({ userId });
    await Post.deleteMany({ userId });
    await SocialAccount.deleteMany({ userId });

    // 3. Remove Shorts/Edits/Assets from DB, then unlink render files from reconstructed manifest
    await Edit.deleteMany({ userId });
    await Short.deleteMany({ userId });
    await Asset.deleteMany({ userId });
    for (const entry of renderEntries) {
      await assertStillDeleting();
      await unlinkContainedRenderFile(entry.filePath, entry.shortRenderDir, resolvedRenderDir, ownerId, unlinkFile);
      const captionsDir = `${entry.filePath}.captions`;
      let captionsReady = false;
      try {
        await assertCanonicalDir(captionsDir);
        captionsReady = true;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (captionsReady) {
        for (const extra of ['captions.ass', 'watermark.png']) {
          await unlinkContainedRegularFile(path.join(captionsDir, extra), captionsDir, unlinkFile);
        }
        await removeEmptyDir(captionsDir, removeDir);
      }
      await removeEmptyDir(entry.shortRenderDir, removeDir);
    }
    await removeEmptyDir(path.join(resolvedRenderDir, ownerId), removeDir);

    // 4. Clear pending BullMQ analysis deliveries when present, then clean video DB rows & media files
    const runsWithDeliveries = await AnalysisRun.find({ userId, delivery: { $gt: 0 } })
      .select('videoId')
      .lean();
    for (const videoId of new Set(runsWithDeliveries.map(r => String(r.videoId)))) {
      await clearDeliveries({ userId, videoId }, assertStillDeleting);
    }
    const ingestRows = await IngestOutbox.find({ userId }).select('videoId').lean();
    const deliveryVideoIds = [...new Set(ingestRows.map(r => String(r.videoId)).concat(manifest.videoIds))];
    for (const videoId of deliveryVideoIds) {
      await clearIngestDeliveries({ userId, videoId }, assertStillDeleting);
    }

    for (const video of videos) {
      await assertStillDeleting();
      await PermissionRecord.deleteMany({ userId, videoId: video._id });
      await Transcript.deleteMany({ userId, videoId: video._id });
      await Scene.deleteMany({ userId, videoId: video._id });
      await SignalSet.deleteMany({ userId, videoId: video._id });
      await Moment.deleteMany({ userId, videoId: video._id });
      await AnalysisRun.deleteMany({ userId, videoId: video._id });
      await IngestOutbox.deleteMany({ userId, videoId: video._id });
      await Video.deleteOne({ _id: video._id, userId });
      if (await Video.exists({ _id: video._id, userId }) ||
          await PermissionRecord.exists({ userId, videoId: video._id })) {
        throw new Error('Video database cleanup not confirmed');
      }
    }

    if (mediaFiles.length) {
      await assertCanonicalDir(resolvedMediaDir);
    }
    for (const filePath of mediaFiles) {
      await assertStillDeleting();
      if (!await hasRemainingMediaReference(filePath, userId)) {
        await unlinkContainedRegularFile(filePath, resolvedMediaDir, unlinkFile);
      }
    }

    // 5. Sweep any remaining user-owned records
    const ownerModels = [
      GenerationBatch,
      PermissionRecord,
      IngestOutbox,
      Transcript,
      SignalSet,
      Scene,
      Moment,
      AnalysisRun,
      Job,
      BrandKit,
      CaptionPreset,
      ThumbnailTemplate,
      AuditLog,
    ];
    for (const Model of ownerModels) {
      await Model.deleteMany({ userId });
    }

    // 6. Remove current and abandoned custom avatar PNGs safely if present
    if (avatarFiles.length) {
      await assertCanonicalDir(resolvedAvatarDir);
    }
    for (const avatarPath of avatarFiles) {
      await assertStillDeleting();
      await unlinkContainedRegularFile(avatarPath, resolvedAvatarDir, unlinkFile);
    }

    // 7. Confirm zero remaining owned records across all collections before removing User
    const allOwnedModels = [
      RefreshSession,
      SocialAccount,
      Post,
      Metric,
      Short,
      Edit,
      Asset,
      Video,
      VideoLease,
      VideoDeletionJournal,
      ...ownerModels,
    ];
    for (const Model of allOwnedModels) {
      if (await Model.exists({ userId })) {
        throw new Error(`Owned records remain in ${Model.modelName}`);
      }
    }

    const removed = await User.deleteOne(
      { _id: userId, deletionState: 'deleting', 'deletionLock.token': lockToken },
      { writeConcern: { w: 'majority', j: true } },
    );
    if (removed.deletedCount !== 1) throw new Error('User deletion was not confirmed');
    await AccountDeletionEvidence.deleteMany(
      { userId },
      { writeConcern: { w: 'majority', j: true } },
    );
    deleted = true;
    return { deleted: true };
  } finally {
    if (acquiredLock && !deleted) {
      await User.updateOne(
        { _id: userId, 'deletionLock.token': lockToken },
        { $unset: { deletionLock: 1 } },
        { writeConcern: { w: 'majority', j: true } },
      ).catch(() => {});
    }
    activeCleanups.delete(idKey);
  }
}

export async function deleteAccountForUser(userId, input, options = {}) {
  let expectedSessionVersion;
  if (Object.hasOwn(options, 'expectedSessionVersion')) {
    if (!Number.isSafeInteger(options.expectedSessionVersion) || options.expectedSessionVersion < 0) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Authentication required');
    }
    expectedSessionVersion = options.expectedSessionVersion;
  }

  const user = await User.findById(userId)
    .select('+accountOperations +deletionState +passwordHash +googleSubject');
  if (!user || user.deletionState === 'deleting') {
    throw new HttpError(409, 'ACCOUNT_UNAVAILABLE', 'Account is unavailable for deletion');
  }

  if (expectedSessionVersion === undefined) {
    expectedSessionVersion = user.sessionVersion ?? 0;
  } else if ((user.sessionVersion ?? 0) !== expectedSessionVersion) {
    throw new HttpError(401, 'UNAUTHORIZED', 'Session has been invalidated. Sign in again before deleting your account.');
  }

  const credentialProof = user.googleSubject
    ? { sessionVersion: expectedSessionVersion, googleSubject: user.googleSubject }
    : { sessionVersion: expectedSessionVersion, passwordHash: user.passwordHash };

  await verifyRecentIdentity(user, input, options);

  if (user.accountOperations?.length) {
    throw new HttpError(409, 'ACCOUNT_BUSY', 'An operation is currently active on your account. Try again shortly.');
  }
  await checkBlockingConditions(userId);

  const began = await beginDeletion(userId, credentialProof);
  if (!began) {
    const current = await User.findById(userId)
      .select('+deletionState +passwordHash +googleSubject +accountOperations')
      .lean();
    if (!current || current.deletionState === 'deleting') {
      throw new HttpError(409, 'ACCOUNT_UNAVAILABLE', 'Account is unavailable for deletion');
    }
    const credentialsChanged = (current.sessionVersion ?? 0) !== expectedSessionVersion ||
      (user.googleSubject
        ? current.googleSubject !== user.googleSubject
        : Boolean(current.googleSubject) || current.passwordHash !== user.passwordHash);
    if (credentialsChanged) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Session or credentials changed. Please sign in and verify again.');
    }
    throw new HttpError(409, 'ACCOUNT_BUSY', 'Account is currently busy with another operation. Try again shortly.');
  }

  try {
    const result = await cleanupDeletingAccount(userId, options.cleanup);
    if (result?.deleted) return { status: 'deleted' };
    return (await User.exists({ _id: userId })) ? { status: 'deleting' } : { status: 'deleted' };
  } catch (error) {
    // Session is already permanently invalidated (deletionState='deleting', sessionVersion++).
    // Durable startup/background recovery will resume cleanup safely.
    console.error('Deferred account deletion cleanup for user:', String(userId), error.message);
    return { status: 'deleting' };
  }
}

async function reconcileOrphanedDeletionEvidence() {
  for await (const evidence of AccountDeletionEvidence.find({}).select('_id userId').lean().cursor()) {
    try {
      if (!mongoose.isValidObjectId(evidence.userId)) continue;
      if (activeCleanups.has(String(evidence.userId))) continue;
      const existingUser = await User.findOne({ _id: evidence.userId })
        .readConcern('majority')
        .select('_id')
        .lean();
      if (existingUser !== null) continue;
      await AccountDeletionEvidence.deleteOne(
        { _id: evidence._id, userId: evidence.userId },
        { writeConcern: { w: 'majority', j: true } },
      );
    } catch (error) {
      console.error('Reconcile orphaned deletion evidence failed:', String(evidence._id), error.message);
    }
  }
}

export async function resumeDeletingAccounts(options = {}) {
  if (mongoose.connection.readyState !== 1 || resumingAccounts) return;
  resumingAccounts = true;
  try {
    const filter = {
      deletionState: 'deleting',
      deletionLock: { $exists: false },
    };
    for await (const { _id } of User.find(filter).select('_id').lean().cursor()) {
      try {
        await cleanupDeletingAccount(_id, options);
      } catch (error) {
        console.error('Resume deleting account failed:', String(_id), error.message);
      }
    }
    await reconcileOrphanedDeletionEvidence();
  } finally {
    resumingAccounts = false;
  }
}
