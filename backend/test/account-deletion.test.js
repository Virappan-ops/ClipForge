import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import bcrypt from 'bcrypt';
import express from 'express';
import cookieParser from 'cookie-parser';
import mongoose from 'mongoose';
import request from 'supertest';

const suiteStorageRoot = fs.realpathSync.native(
  fs.mkdtempSync(path.join(tmpdir(), 'cf-acct-del-suite-')),
);
const suiteMediaRoot = path.join(suiteStorageRoot, 'media');
const suiteExportRoot = path.join(suiteStorageRoot, 'exports');
fs.mkdirSync(path.join(suiteMediaRoot, 'uploads'), { recursive: true });
fs.mkdirSync(suiteExportRoot, { recursive: true });

process.env.NODE_ENV = 'test';
const mongo = new URL(process.env.MONGO_URI || 'mongodb://127.0.0.1:27017');
mongo.pathname = '/account_deletion_test_' + randomUUID().replaceAll('-', '');
process.env.MONGO_URI = mongo.href;
process.env.MEDIA_ROOT = suiteMediaRoot;
process.env.EXPORT_ROOT = suiteExportRoot;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');
process.env.TOKEN_ENC_KEY = randomBytes(32).toString('base64');
process.env.GOOGLE_LOGIN_CLIENT_ID = 'test-google-client';

const { authRouter } = await import('../src/modules/auth/auth.routes.js');
const { issueSession } = await import('../src/modules/auth/auth.service.js');
const { createVideoRouter } = await import('../src/modules/videos/videos.routes.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { requireAuth } = await import('../src/middleware/requireAuth.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');
const { admit, beginDeletion, release } = await import('../src/services/accountLifecycle.js');
const {
  cleanupDeletingAccount,
  deleteAccountForUser,
  reconcileStaleDeletionLock,
  resumeDeletingAccounts,
} = await import('../src/modules/auth/accountDeletion.js');
const { createEventsRouter } = await import('../src/modules/events/events.routes.js');
const { closeEventTicketStore } = await import('../src/modules/events/events.tickets.js');
const { tokenCrypto } = await import('../src/modules/social/tokenCrypto.js');
const { User } = await import('../src/models/user.js');
const { RefreshSession } = await import('../src/models/refreshSession.js');
const {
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
} = await import('../src/models/media.js');
const { Asset, Edit, GenerationBatch, Short } = await import('../src/models/shorts.js');
const { BrandKit, CaptionPreset, ThumbnailTemplate } = await import('../src/models/brand.js');
const { Metric, Post, SocialAccount } = await import('../src/models/social.js');
const { AccountDeletionEvidence, AuditLog, Job } = await import('../src/models/operations.js');
const { default: layouts } = await import('../src/modules/shorts/layouts.json', { with: { type: 'json' } });

async function exists(filePath) {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

test('Account deletion enforces auth, rejects busy/recovery states, isolates accounts and recovers after interruption', async t => {
  await mongoose.connect(mongo.href, { serverSelectionTimeoutMS: 5000 });
  const root = await mkdtemp(path.join(tmpdir(), 'cf-acct-del-'));
  const mediaDir = path.join(root, 'uploads');
  const renderDir = path.join(root, 'renders');
  const avatarDir = path.join(root, 'avatars');
  const exportDir = path.join(root, 'exports');
  await Promise.all([
    mkdir(mediaDir, { recursive: true }),
    mkdir(renderDir, { recursive: true }),
    mkdir(avatarDir, { recursive: true }),
    mkdir(exportDir, { recursive: true }),
  ]);

  t.after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRouter);
  app.get('/api/protected', requireAuth, (req, res) => res.json({ id: req.user.id }));
  app.use(errorHandler);

  const password = 'Correct-Password-1234!';
  const passwordHash = await bcrypt.hash(password, 10);
  const avatarA = randomUUID();
  const avatarB = randomUUID();

  const [userA, userB, googleUser] = await User.create([
    { email: 'a@example.test', name: 'User A', passwordHash, customAvatar: avatarA },
    { email: 'b@example.test', name: 'User B', passwordHash, customAvatar: avatarB },
    { email: 'g@example.test', name: 'Google User', googleSubject: 'sub-g-1', emailVerifiedAt: new Date() },
  ]);

  const sessionA = await issueSession(userA);
  const sessionB = await issueSession(userB);

  // 1. Auth & confirmation checks via HTTP route
  await request(app).post('/api/auth/account/delete').send({ confirm: true, password }).expect(401);
  await request(app)
    .post('/api/auth/account/delete')
    .set('Authorization', 'Bearer ' + sessionA.accessToken)
    .send({ confirm: false, password })
    .expect(400);
  await request(app)
    .post('/api/auth/account/delete')
    .set('Authorization', 'Bearer ' + sessionA.accessToken)
    .send({ confirm: true, password: 'Wrong-Password!' })
    .expect(401);

  // Google reauth mismatch & verification
  const nonce = 'b'.repeat(64);
  const consumeOk = async () => true;
  await assert.rejects(
    deleteAccountForUser(googleUser._id, { confirm: true, credential: 'tok', googleChallenge: nonce }, {
      verifyGoogle: async () => ({ getPayload: () => ({ aud: 'test-google-client', iss: 'accounts.google.com', exp: Math.floor(Date.now() / 1000) + 60, email_verified: true, email: 'other@example.test', sub: 'wrong-sub', nonce }) }),
      consumeNonce: consumeOk,
    }),
    { code: 'IDENTITY_MISMATCH' }
  );

  // 2. Populate owned records & files for User A and User B
  const fileAOnly = path.join(mediaDir, `${randomUUID()}.mp4`);
  const fileShared = path.join(mediaDir, `${randomUUID()}.mp4`);
  const fileBOnly = path.join(mediaDir, `${randomUUID()}.mp4`);
  const exportCopy = path.join(exportDir, 'independent-copy.mp4');
  await Promise.all([
    writeFile(fileAOnly, 'video-a'),
    writeFile(fileShared, 'shared-media'),
    writeFile(fileBOnly, 'video-b'),
    writeFile(exportCopy, 'export-copy'),
    writeFile(path.join(avatarDir, `${userA.id}-${avatarA}.png`), 'png-a'),
    writeFile(path.join(avatarDir, `${userB.id}-${avatarB}.png`), 'png-b'),
  ]);

  const videoA = await Video.create({ userId: userA._id, title: 'Vid A', sourceType: 'upload', filePath: fileAOnly, proxyPath: fileShared, status: 'ready' });
  const videoB = await Video.create({ userId: userB._id, title: 'Vid B', sourceType: 'upload', filePath: fileBOnly, proxyPath: fileShared, status: 'ready' });
  await PermissionRecord.create([
    { userId: userA._id, videoId: videoA._id, type: 'self-recorded', attestedAt: new Date(), attestedBy: userA._id },
    { userId: userB._id, videoId: videoB._id, type: 'self-recorded', attestedAt: new Date(), attestedBy: userB._id },
  ]);
  await IngestOutbox.create({ userId: userA._id, videoId: videoA._id, generationId: 'g1', steps: { probe: 'completed' } });
  const runA = await AnalysisRun.create({ userId: userA._id, videoId: videoA._id, status: 'completed', delivery: 1, engineCompleted: true });
  await GenerationBatch.create({ userId: userA._id, videoId: videoA._id, analysisRunId: runA._id, idempotencyKey: 'account-cleanup' });
  await Transcript.create({ userId: userA._id, videoId: videoA._id, analysisRunId: runA._id, chunkIndex: 0, words: [] });
  await Scene.create({ userId: userA._id, videoId: videoA._id, analysisRunId: runA._id, index: 0, start: 0, end: 2 });
  await SignalSet.create({ userId: userA._id, videoId: videoA._id, analysisRunId: runA._id, version: 1, artifact: {} });
  const momentA = await Moment.create({ userId: userA._id, videoId: videoA._id, analysisRunId: runA._id, candidateId: 'c1', start: 0, end: 15, state: 'confirmed' });

  const shortAId = new mongoose.Types.ObjectId();
  const attemptA = randomUUID();
  const shortARenderDir = path.join(renderDir, userA.id, String(shortAId));
  await mkdir(shortARenderDir, { recursive: true });
  const renderA = path.join(shortARenderDir, `${attemptA}.mp4`);
  await writeFile(renderA, 'render-a');
  await Short.create({
    _id: shortAId,
    userId: userA._id,
    videoId: videoA._id,
    momentId: momentA._id,
    status: 'ready',
    delivery: 1,
    attemptToken: attemptA,
    renderPath: renderA,
    title: 'Short A',
  });
  await Edit.create({
    userId: userA._id,
    shortId: shortAId,
    version: 1,
    edl: {
      version: 1,
      id: String(momentA._id),
      fps: 30,
      resolution: [1080, 1920],
      duration: 15,
      assets: [{ id: 'source', kind: 'video', path: `video:${videoA.id}`, duration: 30 }],
      tracks: [
        { id: 'v1', type: 'video', items: [{ id: 'c1', assetId: 'source', start: 0, duration: 15, in: 0, out: 15 }] },
        { id: 'a1', type: 'audio', items: [] },
        { id: 't1', type: 'text', items: [] },
      ],
      captions: null,
      layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
      export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
    },
  });
  await Asset.create({ userId: userA._id, kind: 'image', path: 'asset:a' });
  await BrandKit.create([
    { userId: userA._id, name: 'Kit A', colors: ['#111111'] },
    { userId: userB._id, name: 'Kit B', colors: ['#222222'] },
  ]);
  await CaptionPreset.create({ userId: userA._id, name: 'Preset A' });
  await ThumbnailTemplate.create({ userId: userA._id, name: 'Tpl A' });
  await Job.create({ userId: userA._id, queue: 'ingest', type: 'probe', videoId: videoA._id, state: 'completed' });
  await AuditLog.create({ userId: userA._id, action: 'test.audit' });

  const acctA = new mongoose.Types.ObjectId();
  const refreshPlain = 'plain-youtube-refresh-token';
  await SocialAccount.create({
    _id: acctA,
    userId: userA._id,
    platform: 'youtube',
    externalId: 'UC-A',
    displayName: 'Channel A',
    status: 'connected',
    credentialVersion: 1,
    refreshTokenEnc: tokenCrypto().seal(refreshPlain, userA.id, String(acctA), 'refresh'),
  });
  const postA = await Post.create({
    userId: userA._id,
    shortId: shortAId,
    socialAccountId: acctA,
    platform: 'youtube',
    status: 'published',
    remoteId: 'yt-video-123',
  });
  await Metric.create({ userId: userA._id, postId: postA._id, source: 'actual', availability: 'available', views: 50 });

  // 3. Busy / unresolved recovery rejections (must NOT force-release or beginDeletion)
  const opToken = await admit(userA.id, 'upload', 'pending.mp4', mediaDir);
  await assert.rejects(deleteAccountForUser(userA._id, { confirm: true, password }), { code: 'ACCOUNT_BUSY' });
  assert.equal((await User.findById(userA._id).select('+deletionState')).deletionState, undefined);
  await release(userA.id, opToken);

  const lease = await VideoLease.create({
    userId: userA._id, videoId: videoA._id, kind: 'ingest', token: 'l1', ownerId: 'w1',
    leaseUntil: new Date(Date.now() + 60_000), heartbeatAt: new Date(),
  });
  await assert.rejects(deleteAccountForUser(userA._id, { confirm: true, password }), { code: 'ACCOUNT_BUSY' });
  await VideoLease.deleteOne({ _id: lease._id });

  const journal = await VideoDeletionJournal.create({
    userId: userA._id, videoId: videoA._id, videoSnapshot: videoA.toObject(), stage: 'needs_review',
  });
  await assert.rejects(deleteAccountForUser(userA._id, { confirm: true, password }), { code: 'ACCOUNT_RECOVERY_REQUIRED' });
  await VideoDeletionJournal.deleteOne({ _id: journal._id });

  await AnalysisRun.updateOne({ _id: runA._id }, { $set: { submitting: true } });
  await assert.rejects(deleteAccountForUser(userA._id, { confirm: true, password }), { code: 'ACCOUNT_RECOVERY_REQUIRED' });
  await AnalysisRun.updateOne({ _id: runA._id }, { $unset: { submitting: 1 } });

  await Post.updateOne({ _id: postA._id }, { $set: { status: 'needs_review' } });
  await assert.rejects(deleteAccountForUser(userA._id, { confirm: true, password }), { code: 'ACCOUNT_RECOVERY_REQUIRED' });
  await Post.updateOne({ _id: postA._id }, { $set: { status: 'published' } });

  // 4. Begin deletion + interrupted cleanup recovery
  const revoked = [];
  let clearCalled = 0;
  let failOnce = true;
  const cleanupOpts = {
    mediaDir,
    renderDir,
    avatarDir,
    revoke: async tok => { revoked.push(tok); return true; },
    clearDeliveries: async () => { clearCalled++; },
    unlinkFile: async target => {
      if (failOnce && target === path.resolve(fileAOnly)) {
        failOnce = false;
        throw new Error('Simulated disk failure');
      }
      const { unlink } = await import('node:fs/promises');
      return unlink(target);
    },
  };

  assert.equal(await beginDeletion(userA.id), true);
  // Session invalidated immediately by beginDeletion
  await request(app).get('/api/protected').set('Authorization', 'Bearer ' + sessionA.accessToken).expect(401);
  await request(app).post('/api/auth/refresh').set('Cookie', 'refreshToken=' + sessionA.refreshToken).expect(409);

  // First cleanup attempt fails mid-way
  await assert.rejects(cleanupDeletingAccount(userA._id, cleanupOpts), /Simulated disk failure/);
  assert.ok(await User.exists({ _id: userA._id, deletionState: 'deleting' }));

  // Resume cleanup idempotently -> completes and removes User A
  await resumeDeletingAccounts(cleanupOpts);
  assert.equal(await User.exists({ _id: userA._id }), null);
  await request(app).post('/api/auth/refresh').set('Cookie', 'refreshToken=' + sessionA.refreshToken).expect(409);
  assert.deepEqual(revoked, [refreshPlain]);
  assert.equal(clearCalled, 1);

  // Verify ALL Account A records & exclusive files are gone
  for (const Model of [
    RefreshSession, SocialAccount, Post, Metric, Short, Edit, Asset, GenerationBatch, Video,
    PermissionRecord, IngestOutbox, Transcript, SignalSet, Scene, Moment, AnalysisRun,
    BrandKit, CaptionPreset, ThumbnailTemplate, Job, AuditLog,
  ]) {
    assert.equal(await Model.exists({ userId: userA._id }), null, `${Model.modelName} still has userA data`);
  }
  assert.equal(await exists(fileAOnly), false);
  assert.equal(await exists(renderA), false);
  assert.equal(await exists(path.join(avatarDir, `${userA.id}-${avatarA}.png`)), false);

  // Verify Account B data, shared file, User B files, and independent export copy remain intact
  assert.ok(await User.exists({ _id: userB._id }));
  assert.ok(await Video.exists({ _id: videoB._id, userId: userB._id }));
  assert.ok(await BrandKit.exists({ userId: userB._id }));
  assert.equal(await exists(fileBOnly), true);
  assert.equal(await exists(fileShared), true);
  assert.equal(await exists(path.join(avatarDir, `${userB.id}-${avatarB}.png`)), true);
  assert.equal(await readFile(exportCopy, 'utf8'), 'export-copy');
  await request(app).get('/api/protected').set('Authorization', 'Bearer ' + sessionB.accessToken).expect(200);

  // 5. Google user successful full deletion with mocked Google identity verification
  await deleteAccountForUser(googleUser._id, { confirm: true, credential: 'tok-g', googleChallenge: nonce }, {
    verifyGoogle: async () => ({
      getPayload: () => ({
        aud: 'test-google-client',
        iss: 'accounts.google.com',
        exp: Math.floor(Date.now() / 1000) + 60,
        email_verified: true,
        email: 'g@example.test',
        sub: 'sub-g-1',
        nonce,
      }),
    }),
    consumeNonce: consumeOk,
    cleanup: { mediaDir, renderDir, avatarDir, revoke: async () => true, clearDeliveries: async () => {} },
  });
  assert.equal(await User.exists({ _id: googleUser._id }), null);
});

test('HTTP account deletion coordinates mutating route claims, video deletion races, and cross-process cleanup locks', async t => {
  await mongoose.connect(mongo.href, { serverSelectionTimeoutMS: 5000 });
  const uploadRoot = path.resolve(mediaRoot);
  assert.equal(uploadRoot, path.resolve(suiteMediaRoot, 'uploads'));

  let moveEntered;
  let releaseMove;
  const moveEnteredPromise = new Promise(resolve => { moveEntered = resolve; });
  const moveGate = new Promise(resolve => { releaseMove = resolve; });

  t.after(async () => {
    releaseMove?.();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const { rename } = await import('node:fs/promises');
  let gateActive = false;
  const controlledRename = async (src, dst) => {
    if (gateActive) {
      gateActive = false;
      moveEntered();
      await moveGate;
    }
    return rename(src, dst);
  };

  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRouter);
  app.use('/api/videos', createVideoRouter({ renameFile: controlledRename }));
  app.use(errorHandler);

  const password = 'Correct-Password-1234!';
  const passwordHash = await bcrypt.hash(password, 10);

  // 1. In-flight DELETE /api/videos/:id holds claims until work completes and blocks /api/auth/account/delete
  const user1 = await User.create({ email: 'race1@example.test', name: 'Race 1', passwordHash });
  const session1 = await issueSession(user1);
  const file1 = path.join(uploadRoot, `${randomUUID()}.mp4`);
  await writeFile(file1, 'video-1');
  const video1 = await Video.create({ userId: user1._id, title: 'Race Vid 1', sourceType: 'upload', filePath: file1, status: 'ready' });
  await PermissionRecord.create({ userId: user1._id, videoId: video1._id, type: 'self-recorded', attestedAt: new Date(), attestedBy: user1._id });
  await BrandKit.create({ userId: user1._id, name: 'Race Kit', colors: ['#abcdef'] });

  gateActive = true;
  const deleteVideoPromise = new Promise((resolve, reject) => {
    request(app)
      .delete(`/api/videos/${video1.id}`)
      .set('Authorization', `Bearer ${session1.accessToken}`)
      .expect(204)
      .end((error, response) => (error ? reject(error) : resolve(response)));
  });

  await moveEnteredPromise;
  const activeOps = await User.findById(user1._id).select('+accountOperations').lean();
  assert.ok(activeOps.accountOperations.some(op => op.kind === 'http:DELETE'));
  assert.ok(activeOps.accountOperations.some(op => op.kind === 'video-delete'));

  const busyRes = await request(app)
    .post('/api/auth/account/delete')
    .set('Authorization', `Bearer ${session1.accessToken}`)
    .send({ confirm: true, password })
    .expect(409);
  assert.equal(busyRes.body.error.code, 'ACCOUNT_BUSY');
  assert.equal(await beginDeletion(user1.id), false);

  releaseMove();
  await deleteVideoPromise;

  // Claims must ALREADY be released before the 204 response is delivered
  const afterDeleteOps = await User.findById(user1._id).select('+accountOperations').lean();
  assert.equal(afterDeleteOps.accountOperations?.length ?? 0, 0);

  // Now HTTP POST /api/auth/account/delete succeeds cleanly
  await request(app)
    .post('/api/auth/account/delete')
    .set('Authorization', `Bearer ${session1.accessToken}`)
    .send({ confirm: true, password })
    .expect(204);
  assert.equal(await User.exists({ _id: user1._id }), null);
  assert.equal(await BrandKit.exists({ userId: user1._id }), null);
  assert.equal(await exists(file1), false);

  // 2. Once deletion begins, both HTTP and direct deleteVideoForUser fail closed without touching leases/journals/files
  const user2 = await User.create({ email: 'race2@example.test', name: 'Race 2', passwordHash });
  const session2 = await issueSession(user2);
  const file2 = path.join(uploadRoot, `${randomUUID()}.mp4`);
  await writeFile(file2, 'video-2');
  const video2 = await Video.create({ userId: user2._id, title: 'Race Vid 2', sourceType: 'upload', filePath: file2, status: 'ready' });

  assert.equal(await beginDeletion(user2.id), true);
  await request(app)
    .delete(`/api/videos/${video2.id}`)
    .set('Authorization', `Bearer ${session2.accessToken}`)
    .expect(401);
  await assert.rejects(deleteVideoForUser(user2._id, video2._id), { code: 'ACCOUNT_UNAVAILABLE' });
  assert.equal(await VideoLease.exists({ userId: user2._id }), null);
  assert.equal(await VideoDeletionJournal.exists({ userId: user2._id }), null);
  assert.equal(await exists(file2), true);

  // 3. Concurrent in-process cleanup and simulated cross-process DB deletionLock
  const user3 = await User.create({ email: 'lock3@example.test', name: 'Lock 3', passwordHash });
  const file3 = path.join(uploadRoot, `${randomUUID()}.mp4`);
  await writeFile(file3, 'video-3');
  await Video.create({ userId: user3._id, title: 'Lock Vid 3', sourceType: 'upload', filePath: file3, status: 'ready' });
  assert.equal(await beginDeletion(user3.id), true);

  let unlinks3 = 0;
  const { unlink } = await import('node:fs/promises');
  const opts3 = {
    mediaDir: uploadRoot,
    revoke: async () => true,
    clearDeliveries: async () => {},
    unlinkFile: async target => {
      unlinks3++;
      return unlink(target);
    },
  };
  const [r1, r2] = await Promise.all([
    cleanupDeletingAccount(user3._id, opts3),
    cleanupDeletingAccount(user3._id, opts3),
  ]);
  assert.equal([r1.deleted, r2.deleted].filter(Boolean).length, 1);
  assert.equal([r1.skipped, r2.skipped].filter(Boolean).length, 1);
  assert.equal(unlinks3, 1);
  assert.equal(await User.exists({ _id: user3._id }), null);

  // Active lock owned by another API process prevents concurrent startup/periodic recovery even when old
  const user4 = await User.create({ email: 'lock4@example.test', name: 'Lock 4', passwordHash });
  const file4 = path.join(uploadRoot, `${randomUUID()}.mp4`);
  await writeFile(file4, 'video-4');
  await Video.create({ userId: user4._id, title: 'Lock Vid 4', sourceType: 'upload', filePath: file4, status: 'ready' });
  assert.equal(await beginDeletion(user4.id), true);
  await User.updateOne(
    { _id: user4._id },
    {
      $set: {
        deletionLock: {
          token: 'remote-api-process',
          startedAt: new Date(Date.now() - 86_400_000),
          heartbeatAt: new Date(Date.now() - 86_400_000),
        },
      },
    },
  );

  const opts4 = {
    mediaDir: uploadRoot,
    revoke: async () => true,
    clearDeliveries: async () => {},
  };
  const skippedByLock = await cleanupDeletingAccount(user4._id, opts4);
  assert.deepEqual(skippedByLock, { deleted: false, skipped: true });
  await resumeDeletingAccounts(opts4);
  assert.ok(await User.exists({ _id: user4._id, deletionState: 'deleting' }));
  assert.equal(await exists(file4), true);

  // Offline reconciliation refuses without verified stop or exact token match
  await assert.rejects(
    reconcileStaleDeletionLock(user4._id, { observedLockToken: 'remote-api-process', previousHolderStopped: false }),
    { code: 'HOLDER_NOT_VERIFIED' },
  );
  assert.deepEqual(
    await reconcileStaleDeletionLock(user4._id, { observedLockToken: 'wrong-token', previousHolderStopped: true }),
    { reconciled: false },
  );
  assert.deepEqual(
    await reconcileStaleDeletionLock(user4._id, { observedLockToken: 'remote-api-process', previousHolderStopped: true }),
    { reconciled: true },
  );
  await resumeDeletingAccounts(opts4);
  assert.equal(await User.exists({ _id: user4._id }), null);
  assert.equal(await exists(file4), false);

  // 4. Already-authenticated request race: session passes User.findOne just as beginDeletion runs before admit()
  const user5 = await User.create({ email: 'race5@example.test', name: 'Race 5', passwordHash });
  const session5 = await issueSession(user5);
  const file5 = path.join(uploadRoot, `${randomUUID()}.mp4`);
  await writeFile(file5, 'video-5');
  const video5 = await Video.create({ userId: user5._id, title: 'Race Vid 5', sourceType: 'upload', filePath: file5, status: 'ready' });

  const origFindOne = User.findOne.bind(User);
  let raceTriggered = false;
  const mockedFindOne = t.mock.method(User, 'findOne', (filter, projection, ...rest) => {
    const query = origFindOne(filter, projection, ...rest);
    if (!raceTriggered && filter?.deletionState?.$exists === false && String(filter?._id) === user5.id) {
      raceTriggered = true;
      const origExec = query.exec.bind(query);
      query.exec = async () => {
        const found = await origExec();
        assert.equal(await beginDeletion(user5.id), true);
        return found;
      };
    }
    return query;
  });
  try {
    const raceRes = await request(app)
      .delete(`/api/videos/${video5.id}`)
      .set('Authorization', `Bearer ${session5.accessToken}`)
      .expect(409);
    assert.equal(raceRes.body.error.code, 'ACCOUNT_UNAVAILABLE');
  } finally {
    mockedFindOne.mock.restore();
  }
  assert.equal(await VideoLease.exists({ userId: user5._id }), null);
  assert.equal(await VideoDeletionJournal.exists({ userId: user5._id }), null);
  assert.equal(await exists(file5), true);
  await resumeDeletingAccounts({ mediaDir: uploadRoot, revoke: async () => true, clearDeliveries: async () => {} });
  assert.equal(await User.exists({ _id: user5._id }), null);
  assert.equal(await exists(file5), false);
});

test('Security hardening: lock non-takeover, manifest containment, credential race, storage check, abandoned avatars, and SSE invalidation', async t => {
  await mongoose.connect(mongo.href, { serverSelectionTimeoutMS: 5000 });
  const root = fs.realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cf-acct-sec-')));
  const mediaDir = path.join(root, 'uploads');
  const renderDir = path.join(root, 'renders');
  const avatarDir = path.join(root, 'avatars');
  await Promise.all([
    mkdir(mediaDir, { recursive: true }),
    mkdir(renderDir, { recursive: true }),
    mkdir(avatarDir, { recursive: true }),
  ]);

  let releasePausedCleanup;
  const pausedGate = new Promise(resolve => { releasePausedCleanup = resolve; });

  t.after(async () => {
    releasePausedCleanup?.();
    await closeEventTicketStore();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await rm(root, { recursive: true, force: true });
  });

  const password = 'Correct-Password-1234!';
  const passwordHash = await bcrypt.hash(password, 10);
  const { unlink } = await import('node:fs/promises');

  // 1. Paused deletion cleanup holder cannot be displaced even when startedAt/heartbeatAt are aged
  const userLock = await User.create({ email: 'paused-lock@example.test', name: 'Paused Lock', passwordHash });
  const fileLock = path.join(mediaDir, `${randomUUID()}.mp4`);
  await writeFile(fileLock, 'paused-media');
  await Video.create({ userId: userLock._id, title: 'Paused Vid', sourceType: 'upload', filePath: fileLock, status: 'ready' });
  assert.equal(await beginDeletion(userLock.id), true);

  let cleanupEntered;
  const cleanupEnteredPromise = new Promise(resolve => { cleanupEntered = resolve; });
  const pausedCleanupPromise = cleanupDeletingAccount(userLock._id, {
    mediaDir,
    renderDir,
    avatarDir,
    revoke: async () => true,
    clearDeliveries: async () => {},
    unlinkFile: async target => {
      cleanupEntered();
      await pausedGate;
      return unlink(target);
    },
  });
  await cleanupEnteredPromise;
  await User.updateOne(
    { _id: userLock._id },
    {
      $set: {
        'deletionLock.startedAt': new Date(Date.now() - 86_400_000),
        'deletionLock.heartbeatAt': new Date(Date.now() - 86_400_000),
      },
    },
  );
  // Concurrent recovery / cleanup cannot displace paused holder even after lock ages
  await resumeDeletingAccounts({ mediaDir, renderDir, avatarDir, revoke: async () => true, clearDeliveries: async () => {} });
  assert.ok(await User.exists({ _id: userLock._id, deletionState: 'deleting' }));
  releasePausedCleanup();
  const pausedResult = await pausedCleanupPromise;
  assert.deepEqual(pausedResult, { deleted: true });
  assert.equal(await User.exists({ _id: userLock._id }), null);

  // 2. Resumed manifest containment: foreign-owner, outside-root, malformed entries, foreign avatar fail closed before DB/OAuth side effects
  const ownerB = await User.create({ email: 'sec-b@example.test', name: 'Sec B', passwordHash });
  const videoB = await Video.create({ userId: ownerB._id, title: 'B Vid', sourceType: 'upload', filePath: path.join(mediaDir, `${randomUUID()}.mp4`), status: 'ready' });
  const otherAvatarKey = randomUUID();
  const otherAvatarPath = path.join(avatarDir, `${ownerB.id}-${otherAvatarKey}.png`);
  await writeFile(otherAvatarPath, 'b-avatar');

  const outsidePath = path.join(root, 'outside.mp4');
  await writeFile(outsidePath, 'outside');

  const makeManifestTargetUser = async (tag, badManifest, customAvatar = null) => {
    const u = await User.create({ email: `${tag}@example.test`, name: tag, passwordHash, ...(customAvatar ? { customAvatar } : {}) });
    const vFile = path.join(mediaDir, `${randomUUID()}.mp4`);
    await writeFile(vFile, `media-${tag}`);
    const v = await Video.create({ userId: u._id, title: `Vid ${tag}`, sourceType: 'upload', filePath: vFile, status: 'ready' });
    const acct = new mongoose.Types.ObjectId();
    await SocialAccount.create({
      _id: acct,
      userId: u._id,
      platform: 'youtube',
      externalId: `UC-${tag}`,
      displayName: tag,
      status: 'connected',
      credentialVersion: 1,
      refreshTokenEnc: tokenCrypto().seal('tok-' + tag, u.id, String(acct), 'refresh'),
    });
    await BrandKit.create({ userId: u._id, name: `Kit ${tag}`, colors: ['#123456'] });
    assert.equal(await beginDeletion(u.id), true);
    if (badManifest !== null) {
      await User.updateOne({ _id: u._id }, { $set: { deletionManifest: badManifest } });
    }
    return { u, v, vFile };
  };

  const normStorage = {
    mediaDir: process.platform === 'win32' ? path.resolve(mediaDir).toLowerCase() : path.resolve(mediaDir),
    renderDir: process.platform === 'win32' ? path.resolve(renderDir).toLowerCase() : path.resolve(renderDir),
    avatarDir: process.platform === 'win32' ? path.resolve(avatarDir).toLowerCase() : path.resolve(avatarDir),
  };

  let revokeCalls = 0;
  const strictOpts = {
    mediaDir,
    renderDir,
    avatarDir,
    revoke: async () => { revokeCalls++; return true; },
    clearDeliveries: async () => {},
  };

  // 2a. Interrupted/legacy manifest without independent ownership evidence fails closed before DB/OAuth side effects
  const foreignDerived = await makeManifestTargetUser('m-foreign-derived', {
    version: 2,
    storage: normStorage,
    videoIds: [],
    mediaNames: [`${videoB.id}-0123456789abcdef-proxy.mp4`],
    renderTargets: [],
    avatarKeys: [],
  });
  await assert.rejects(cleanupDeletingAccount(foreignDerived.u._id, strictOpts), /Missing independent ownership evidence/);
  assert.equal(revokeCalls, 0);
  assert.ok(await SocialAccount.exists({ userId: foreignDerived.u._id }));
  assert.ok(await BrandKit.exists({ userId: foreignDerived.u._id }));
  assert.ok(await Video.exists({ _id: foreignDerived.v._id }));

  // 2b. Even with valid AccountDeletionEvidence for user's own video, foreign videoId + matching derived file fails closed
  const foreignDerivedFile = path.join(mediaDir, `${videoB.id}-0123456789abcdef-proxy.mp4`);
  await writeFile(foreignDerivedFile, 'foreign-proxy');
  await AccountDeletionEvidence.create({
    userId: foreignDerived.u._id,
    storage: normStorage,
    videoIds: [foreignDerived.v.id],
    mediaNames: [path.basename(foreignDerived.vFile)],
    renderTargets: [],
    avatarKeys: [],
  });
  await User.updateOne(
    { _id: foreignDerived.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [foreignDerived.v.id, videoB.id],
          mediaNames: [path.basename(foreignDerived.vFile), `${videoB.id}-0123456789abcdef-proxy.mp4`],
          renderTargets: [],
          avatarKeys: [],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(foreignDerived.u._id, strictOpts), /Unauthorized or unproven video identity/);
  assert.equal(revokeCalls, 0);
  assert.ok(await SocialAccount.exists({ userId: foreignDerived.u._id }));
  assert.equal(await exists(foreignDerivedFile), true);

  // 2c. Unrelated UUID upload basename and in-flight foreign upload fail closed even with independent evidence
  const unrelatedUploadPath = path.join(mediaDir, `${randomUUID()}.mp4`);
  const inflightForeignName = `${randomUUID()}.mp4`;
  const inflightForeignPath = path.join(mediaDir, inflightForeignName);
  await Promise.all([
    writeFile(unrelatedUploadPath, 'unrelated-upload'),
    writeFile(inflightForeignPath, 'inflight-foreign-upload'),
  ]);
  const inflightToken = await admit(ownerB.id, 'upload', inflightForeignName, path.resolve(mediaDir));
  t.after(async () => { await release(ownerB.id, inflightToken).catch(() => {}); });

  const unrelatedTarget = await makeManifestTargetUser('m-unrelated-uuid', null);
  await AccountDeletionEvidence.create({
    userId: unrelatedTarget.u._id,
    storage: normStorage,
    videoIds: [unrelatedTarget.v.id],
    mediaNames: [path.basename(unrelatedTarget.vFile)],
    renderTargets: [],
    avatarKeys: [],
  });
  await User.updateOne(
    { _id: unrelatedTarget.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [unrelatedTarget.v.id],
          mediaNames: [path.basename(unrelatedTarget.vFile), path.basename(unrelatedUploadPath)],
          renderTargets: [],
          avatarKeys: [],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(unrelatedTarget.u._id, strictOpts), /Unproven media artifact/);
  assert.equal(revokeCalls, 0);
  assert.equal(await exists(unrelatedUploadPath), true);

  await User.updateOne(
    { _id: unrelatedTarget.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [unrelatedTarget.v.id],
          mediaNames: [path.basename(unrelatedTarget.vFile), inflightForeignName],
          renderTargets: [],
          avatarKeys: [],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(unrelatedTarget.u._id, strictOpts), /Unproven media artifact/);
  assert.equal(revokeCalls, 0);
  assert.equal(await exists(inflightForeignPath), true);

  // 2d. Outside-root / traversal, untrusted render dir, and foreign avatar fail closed with independent evidence
  const outsideManifest = await makeManifestTargetUser('m-outside', null);
  await AccountDeletionEvidence.create({
    userId: outsideManifest.u._id,
    storage: normStorage,
    videoIds: [outsideManifest.v.id],
    mediaNames: [path.basename(outsideManifest.vFile)],
    renderTargets: [],
    avatarKeys: [],
  });
  await User.updateOne(
    { _id: outsideManifest.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [outsideManifest.v.id],
          mediaNames: ['../outside.mp4'],
          renderTargets: [],
          avatarKeys: [],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(outsideManifest.u._id, strictOpts), /Invalid media artifact/);
  assert.equal(revokeCalls, 0);
  assert.ok(await SocialAccount.exists({ userId: outsideManifest.u._id }));
  assert.equal(await exists(outsidePath), true);

  const malformedRender = await makeManifestTargetUser('m-render-dir', null);
  await AccountDeletionEvidence.create({
    userId: malformedRender.u._id,
    storage: normStorage,
    videoIds: [malformedRender.v.id],
    mediaNames: [path.basename(malformedRender.vFile)],
    renderTargets: [],
    avatarKeys: [],
  });
  await User.updateOne(
    { _id: malformedRender.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [malformedRender.v.id],
          mediaNames: [],
          renderTargets: [{ shortId: String(new mongoose.Types.ObjectId()), attemptToken: randomUUID(), shortRenderDir: path.join(renderDir, ownerB.id) }],
          avatarKeys: [],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(malformedRender.u._id, strictOpts), /Untrusted render target fields/);
  assert.equal(revokeCalls, 0);
  assert.ok(await BrandKit.exists({ userId: malformedRender.u._id }));

  const foreignAvatar = await makeManifestTargetUser('m-foreign-avatar', null);
  await AccountDeletionEvidence.create({
    userId: foreignAvatar.u._id,
    storage: normStorage,
    videoIds: [foreignAvatar.v.id],
    mediaNames: [path.basename(foreignAvatar.vFile)],
    renderTargets: [],
    avatarKeys: [],
  });
  await User.updateOne(
    { _id: foreignAvatar.u._id },
    {
      $set: {
        deletionManifest: {
          version: 2,
          storage: normStorage,
          videoIds: [foreignAvatar.v.id],
          mediaNames: [],
          renderTargets: [],
          avatarKeys: [`${ownerB.id}-${otherAvatarKey}.png`],
        },
      },
    },
  );
  await assert.rejects(cleanupDeletingAccount(foreignAvatar.u._id, strictOpts), /Invalid avatar identifier/);
  assert.equal(revokeCalls, 0);
  assert.equal(await exists(otherAvatarPath), true);

  // Clean those test users and their evidence cleanly
  for (const item of [foreignDerived, unrelatedTarget, outsideManifest, malformedRender, foreignAvatar]) {
    await User.updateOne({ _id: item.u._id }, { $unset: { deletionManifest: 1 } });
    await AccountDeletionEvidence.deleteMany({ userId: item.u._id });
    await cleanupDeletingAccount(item.u._id, strictOpts);
    assert.equal(await User.exists({ _id: item.u._id }), null);
    assert.equal(await AccountDeletionEvidence.exists({ userId: item.u._id }), null);
  }
  await release(ownerB.id, inflightToken);
  revokeCalls = 0;

  // 2e. Legitimate interrupted cleanup after original Video & Short DB rows are removed succeeds via retained AccountDeletionEvidence
  const interruptedOwner = await User.create({ email: 'interrupted-evidence@example.test', name: 'Interrupted Evidence', passwordHash });
  const intUploadName = `${randomUUID()}.mp4`;
  const intUploadPath = path.join(mediaDir, intUploadName);
  const intVideoId = new mongoose.Types.ObjectId();
  const intDerivedName = `${intVideoId}-0123456789abcdef-proxy.mp4`;
  const intDerivedPath = path.join(mediaDir, intDerivedName);
  await Promise.all([writeFile(intUploadPath, 'int-up'), writeFile(intDerivedPath, 'int-proxy')]);
  await Video.create({
    _id: intVideoId,
    userId: interruptedOwner._id,
    title: 'Interrupted Vid',
    sourceType: 'upload',
    filePath: intUploadPath,
    proxyPath: intDerivedPath,
    status: 'ready',
  });
  assert.equal(await beginDeletion(interruptedOwner.id), true);

  let failAfterDbRemove = true;
  await assert.rejects(
    cleanupDeletingAccount(interruptedOwner._id, {
      ...strictOpts,
      unlinkFile: async target => {
        if (failAfterDbRemove && path.resolve(target) === path.resolve(intDerivedPath)) {
          failAfterDbRemove = false;
          throw new Error('Disk error after Video deletion');
        }
        return unlink(target);
      },
    }),
    /Disk error after Video deletion/,
  );
  // Video record is gone, while User, deletionManifest, and AccountDeletionEvidence remain retained
  assert.equal(await Video.exists({ _id: intVideoId }), null);
  assert.ok(await AccountDeletionEvidence.exists({ userId: interruptedOwner._id }));
  assert.ok(await User.exists({ _id: interruptedOwner._id, deletionState: 'deleting' }));

  await resumeDeletingAccounts(strictOpts);
  assert.equal(await User.exists({ _id: interruptedOwner._id }), null);
  assert.equal(await AccountDeletionEvidence.exists({ userId: interruptedOwner._id }), null);
  assert.equal(await exists(intUploadPath), false);
  assert.equal(await exists(intDerivedPath), false);
  assert.equal(await exists(foreignDerivedFile), true);
  assert.equal(await exists(unrelatedUploadPath), true);
  assert.equal(await exists(inflightForeignPath), true);

  // 3. Credential proof race: password rotation & logout-all between verification and beginDeletion
  const app = express();
  app.use(express.json(), cookieParser());
  app.use('/api/auth', authRouter);
  app.use('/api/events', createEventsRouter({ pollMs: 25 }));
  app.use(errorHandler);

  // 3a. Password rotation during verification rejects deletion
  const userPwdRace = await User.create({ email: 'pwdrace@example.test', name: 'Pwd Race', passwordHash });
  const pwdSession = await issueSession(userPwdRace);
  const origLeaseExists = VideoLease.exists.bind(VideoLease);
  let rotateTriggered = false;
  const leaseMock = t.mock.method(VideoLease, 'exists', async filter => {
    if (!rotateTriggered && String(filter?.userId) === userPwdRace.id) {
      rotateTriggered = true;
      await request(app)
        .post('/api/auth/account/password')
        .set('Authorization', `Bearer ${pwdSession.accessToken}`)
        .send({ current: password, password: 'Rotated-Password-1234!' })
        .expect(204);
    }
    return origLeaseExists(filter);
  });
  try {
    await assert.rejects(
      deleteAccountForUser(userPwdRace._id, { confirm: true, password }, { cleanup: strictOpts }),
      { code: 'UNAUTHORIZED' },
    );
  } finally {
    leaseMock.mock.restore();
  }
  const pwdUserAfter = await User.findById(userPwdRace._id).select('+deletionState').lean();
  assert.equal(pwdUserAfter.deletionState, undefined);
  assert.equal(pwdUserAfter.sessionVersion, 1);

  // 3b. Legacy version-zero user invalidated by logout-all during verification is rejected
  const userLogoutRace = await User.create({ email: 'logoutrace@example.test', name: 'Logout Race', passwordHash });
  await User.collection.updateOne({ _id: userLogoutRace._id }, { $unset: { sessionVersion: 1 } });
  const logoutSession = await issueSession(await User.findById(userLogoutRace._id));
  let logoutTriggered = false;
  const logoutLeaseMock = t.mock.method(VideoLease, 'exists', async filter => {
    if (!logoutTriggered && String(filter?.userId) === userLogoutRace.id) {
      logoutTriggered = true;
      await request(app)
        .post('/api/auth/account/logout-all')
        .set('Authorization', `Bearer ${logoutSession.accessToken}`)
        .expect(204);
    }
    return origLeaseExists(filter);
  });
  try {
    await assert.rejects(
      deleteAccountForUser(userLogoutRace._id, { confirm: true, password }, { cleanup: strictOpts }),
      { code: 'UNAUTHORIZED' },
    );
  } finally {
    logoutLeaseMock.mock.restore();
  }
  const logoutUserAfter = await User.findById(userLogoutRace._id).select('+deletionState').lean();
  assert.equal(logoutUserAfter.deletionState, undefined);
  assert.equal(logoutUserAfter.sessionVersion, 1);

  // 3c. Uncontested legacy version-zero account deletes cleanly via HTTP
  const legacyZeroUser = await User.create({ email: 'legacy0@example.test', name: 'Legacy 0', passwordHash });
  await User.collection.updateOne({ _id: legacyZeroUser._id }, { $unset: { sessionVersion: 1 } });
  const legacyZeroSession = await issueSession(await User.findById(legacyZeroUser._id));
  await request(app)
    .post('/api/auth/account/delete')
    .set('Authorization', `Bearer ${legacyZeroSession.accessToken}`)
    .send({ confirm: true, password })
    .expect(204);
  assert.equal(await User.exists({ _id: legacyZeroUser._id }), null);

  // 3d. Authenticated session version propagation: logout-all after bearer auth and BEFORE deleteAccountForUser rereads User
  const staleVersionUser = await User.create({ email: 'stale-version@example.test', name: 'Stale Version', passwordHash });
  await User.collection.updateOne({ _id: staleVersionUser._id }, { $unset: { sessionVersion: 1 } });
  const staleSession = await issueSession(await User.findById(staleVersionUser._id));
  const origFindById = User.findById.bind(User);
  let injectedLogoutAll = false;
  const findByIdMock = t.mock.method(User, 'findById', (id, ...rest) => {
    const query = origFindById(id, ...rest);
    if (!injectedLogoutAll && String(id) === staleVersionUser.id) {
      injectedLogoutAll = true;
      const origExec = query.exec.bind(query);
      query.exec = async () => {
        await request(app)
          .post('/api/auth/account/logout-all')
          .set('Authorization', `Bearer ${staleSession.accessToken}`)
          .expect(204);
        return origExec();
      };
    }
    return query;
  });
  try {
    await request(app)
      .post('/api/auth/account/delete')
      .set('Authorization', `Bearer ${staleSession.accessToken}`)
      .send({ confirm: true, password })
      .expect(401);
  } finally {
    findByIdMock.mock.restore();
  }
  assert.equal(injectedLogoutAll, true);
  const staleUserAfter = await User.findById(staleVersionUser._id).select('+deletionState').lean();
  assert.equal(staleUserAfter.deletionState, undefined);
  assert.equal(staleUserAfter.sessionVersion, 1);

  // 4. Unavailable managed storage vs already-removed individual file
  const userStorage = await User.create({ email: 'storage-unavail@example.test', name: 'Storage Unavail', passwordHash });
  const unavailMedia = path.join(root, 'storage-sub', 'uploads');
  const unavailRenders = path.join(root, 'storage-sub', 'renders');
  const unavailAvatars = path.join(root, 'storage-sub', 'avatars');
  await Promise.all([
    mkdir(unavailMedia, { recursive: true }),
    mkdir(unavailRenders, { recursive: true }),
    mkdir(unavailAvatars, { recursive: true }),
  ]);
  const storedFile = path.join(unavailMedia, `${randomUUID()}.mp4`);
  await writeFile(storedFile, 'stored-data');
  await Video.create({ userId: userStorage._id, title: 'Stored Vid', sourceType: 'upload', filePath: storedFile, status: 'ready' });
  await BrandKit.create({ userId: userStorage._id, name: 'Stored Kit', colors: ['#654321'] });
  assert.equal(await beginDeletion(userStorage.id), true);

  // Persist manifest cleanly first by simulating interruption on unlink, then hide the storage directory
  let failStorageOnce = true;
  await assert.rejects(cleanupDeletingAccount(userStorage._id, {
    mediaDir: unavailMedia,
    renderDir: unavailRenders,
    avatarDir: unavailAvatars,
    revoke: async () => true,
    clearDeliveries: async () => {},
    unlinkFile: async target => {
      if (failStorageOnce) { failStorageOnce = false; throw new Error('Paused before unlink'); }
      return unlink(target);
    },
  }), /Paused before unlink/);

  const movedMedia = path.join(root, 'storage-sub', 'uploads-unmounted');
  const { rename } = await import('node:fs/promises');
  await rename(unavailMedia, movedMedia);

  // Storage root unavailable -> fails closed and retains User, deletionState, deletionManifest, and BrandKit
  await assert.rejects(cleanupDeletingAccount(userStorage._id, {
    mediaDir: unavailMedia,
    renderDir: unavailRenders,
    avatarDir: unavailAvatars,
    revoke: async () => true,
    clearDeliveries: async () => {},
  }));
  const retainedUser = await User.findById(userStorage._id).select('+deletionState +deletionManifest').lean();
  assert.equal(retainedUser.deletionState, 'deleting');
  assert.ok(retainedUser.deletionManifest?.mediaNames?.length === 1);
  assert.ok(await BrandKit.exists({ userId: userStorage._id }));

  // Remount directory, remove only the individual file -> missing-file recovery succeeds cleanly
  await rename(movedMedia, unavailMedia);
  await unlink(storedFile);
  const recoveredMissingFile = await cleanupDeletingAccount(userStorage._id, {
    mediaDir: unavailMedia,
    renderDir: unavailRenders,
    avatarDir: unavailAvatars,
    revoke: async () => true,
    clearDeliveries: async () => {},
  });
  assert.deepEqual(recoveredMissingFile, { deleted: true });
  assert.equal(await User.exists({ _id: userStorage._id }), null);

  // 5. Abandoned avatar cleanup removes current + abandoned owned avatars, preserves malformed & other owners
  const currentAvatarKey = randomUUID();
  const abandonedAvatarKey = randomUUID();
  const userAvatar = await User.create({
    email: 'abandoned-avatar@example.test',
    name: 'Abandoned Avatar',
    passwordHash,
    customAvatar: currentAvatarKey,
  });
  const currentAvatarPath = path.join(avatarDir, `${userAvatar.id}-${currentAvatarKey}.png`);
  const abandonedAvatarPath = path.join(avatarDir, `${userAvatar.id}-${abandonedAvatarKey}.png`);
  const malformedOwnedPath = path.join(avatarDir, `${userAvatar.id}-not-a-uuid.png`);
  await Promise.all([
    writeFile(currentAvatarPath, 'cur'),
    writeFile(abandonedAvatarPath, 'old'),
    writeFile(malformedOwnedPath, 'malformed'),
  ]);
  await deleteAccountForUser(userAvatar._id, { confirm: true, password }, { cleanup: strictOpts });
  assert.equal(await exists(currentAvatarPath), false);
  assert.equal(await exists(abandonedAvatarPath), false);
  assert.equal(await exists(malformedOwnedPath), true);
  assert.equal(await exists(otherAvatarPath), true);

  // 6. SSE session invalidation: unused tickets & already-open streams across logout-all and account deletion
  const sseServer = app.listen(0);
  t.after(async () => { await new Promise(resolve => sseServer.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${sseServer.address().port}`;

  // 6a. Unused ticket rejected after logout-all
  const sseUser1 = await User.create({ email: 'sse1@example.test', name: 'SSE 1', passwordHash });
  const sseSession1 = await issueSession(sseUser1);
  const unusedTicket1 = (await request(app)
    .post('/api/events/ticket')
    .set('Authorization', `Bearer ${sseSession1.accessToken}`)
    .expect(200)).body.ticket;
  await request(app)
    .post('/api/auth/account/logout-all')
    .set('Authorization', `Bearer ${sseSession1.accessToken}`)
    .expect(204);
  await request(app).get(`/api/events?ticket=${unusedTicket1}`).expect(401);

  // 6b. Unused ticket rejected after beginDeletion
  const sseSession1b = await issueSession(await User.findById(sseUser1._id));
  const unusedTicket1b = (await request(app)
    .post('/api/events/ticket')
    .set('Authorization', `Bearer ${sseSession1b.accessToken}`)
    .expect(200)).body.ticket;
  assert.equal(await beginDeletion(sseUser1.id), true);
  await request(app).get(`/api/events?ticket=${unusedTicket1b}`).expect(401);

  // 6c. Already-open SSE stream terminates without leaking post-invalidation data on logout-all and account deletion
  const sseUser2 = await User.create({ email: 'sse2@example.test', name: 'SSE 2', passwordHash });
  const sseSession2 = await issueSession(sseUser2);
  const openTicket2 = (await request(app)
    .post('/api/events/ticket')
    .set('Authorization', `Bearer ${sseSession2.accessToken}`)
    .expect(200)).body.ticket;
  const resLogoutStream = await fetch(`${baseUrl}/api/events?ticket=${openTicket2}`);
  assert.equal(resLogoutStream.status, 200);
  const readerLogout = resLogoutStream.body.getReader();
  const firstLogoutChunk = new TextDecoder().decode((await readerLogout.read()).value);
  assert.match(firstLogoutChunk, /^event: jobs\n/);

  await request(app)
    .post('/api/auth/account/logout-all')
    .set('Authorization', `Bearer ${sseSession2.accessToken}`)
    .expect(204);
  const sseVid2 = await Video.create({ userId: sseUser2._id, title: 'Post Logout Vid', sourceType: 'upload' });
  await IngestOutbox.create({ userId: sseUser2._id, videoId: sseVid2._id, generationId: 'post-logout-gen', steps: { probe: 'queued' } });

  let extraLogoutOutput = '';
  while (true) {
    const next = await readerLogout.read();
    if (next.done) break;
    extraLogoutOutput += new TextDecoder().decode(next.value);
  }
  assert.equal(extraLogoutOutput.includes('post-logout-gen'), false);

  // Open stream terminated on account deletion
  const sseSession2b = await issueSession(await User.findById(sseUser2._id));
  const openTicket2b = (await request(app)
    .post('/api/events/ticket')
    .set('Authorization', `Bearer ${sseSession2b.accessToken}`)
    .expect(200)).body.ticket;
  const resDeleteStream = await fetch(`${baseUrl}/api/events?ticket=${openTicket2b}`);
  assert.equal(resDeleteStream.status, 200);
  const readerDelete = resDeleteStream.body.getReader();
  const firstDeleteChunk = new TextDecoder().decode((await readerDelete.read()).value);
  assert.match(firstDeleteChunk, /^event: jobs\n/);

  assert.equal(await beginDeletion(sseUser2.id), true);
  await IngestOutbox.create({ userId: sseUser2._id, videoId: sseVid2._id, generationId: 'post-delete-gen', steps: { probe: 'queued' } });

  let extraDeleteOutput = '';
  while (true) {
    const next = await readerDelete.read();
    if (next.done) break;
    extraDeleteOutput += new TextDecoder().decode(next.value);
  }
  assert.equal(extraDeleteOutput.includes('post-delete-gen'), false);

  // 7. Orphaned AccountDeletionEvidence recovery after crash post-User deletion
  const orphanUser = await User.create({ email: 'orphan-ev@example.test', name: 'Orphan Ev', passwordHash });
  const orphanFile = path.join(mediaDir, `${randomUUID()}.mp4`);
  await writeFile(orphanFile, 'orphan-video');
  const orphanVid = await Video.create({ userId: orphanUser._id, title: 'Orphan Vid', sourceType: 'upload', filePath: orphanFile, status: 'ready' });
  assert.equal(await beginDeletion(orphanUser.id), true);

  const origEvidenceDeleteMany = AccountDeletionEvidence.deleteMany.bind(AccountDeletionEvidence);
  let failAfterUserDelete = true;
  const deleteManyMock = t.mock.method(AccountDeletionEvidence, 'deleteMany', (filter, ...rest) => {
    if (failAfterUserDelete && String(filter?.userId) === String(orphanUser._id)) {
      failAfterUserDelete = false;
      throw new Error('Simulated crash after User.deleteOne');
    }
    return origEvidenceDeleteMany(filter, ...rest);
  });
  try {
    await assert.rejects(
      cleanupDeletingAccount(orphanUser._id, strictOpts),
      /Simulated crash after User\.deleteOne/,
    );
  } finally {
    deleteManyMock.mock.restore();
  }
  assert.equal(await User.exists({ _id: orphanUser._id }), null);
  assert.ok(await AccountDeletionEvidence.exists({ userId: orphanUser._id }));

  // Existing active user and existing deleting user with evidence must remain untouched
  const activeEvUser = await User.create({ email: 'active-ev@example.test', name: 'Active Ev', passwordHash });
  const deletingEvUser = await User.create({ email: 'deleting-ev@example.test', name: 'Deleting Ev', passwordHash });
  assert.equal(await beginDeletion(deletingEvUser.id), true);
  await User.updateOne(
    { _id: deletingEvUser._id },
    { $set: { deletionLock: { token: 'active-holder-ev', startedAt: new Date(), heartbeatAt: new Date() } } },
  );
  await AccountDeletionEvidence.create([
    { userId: activeEvUser._id, storage: normStorage, videoIds: [], mediaNames: [], renderTargets: [], avatarKeys: [] },
    { userId: deletingEvUser._id, storage: normStorage, videoIds: [], mediaNames: [], renderTargets: [], avatarKeys: [] },
  ]);

  // DB lookup failure during orphan reconciliation must preserve the orphaned evidence
  const origOrphanFindOne = User.findOne.bind(User);
  const lookupErrMock = t.mock.method(User, 'findOne', (filter, ...rest) => {
    if (filter && String(filter._id) === String(orphanUser._id) && !Object.hasOwn(filter, 'deletionState')) {
      throw new Error('Simulated User lookup outage');
    }
    return origOrphanFindOne(filter, ...rest);
  });
  try {
    await resumeDeletingAccounts(strictOpts);
  } finally {
    lookupErrMock.mock.restore();
  }
  assert.ok(await AccountDeletionEvidence.exists({ userId: orphanUser._id }));
  assert.ok(await AccountDeletionEvidence.exists({ userId: activeEvUser._id }));
  assert.ok(await AccountDeletionEvidence.exists({ userId: deletingEvUser._id }));

  // Normal recovery removes ONLY the orphaned evidence while keeping existing Users' evidence intact
  await resumeDeletingAccounts(strictOpts);
  assert.equal(await AccountDeletionEvidence.exists({ userId: orphanUser._id }), null);
  assert.ok(await AccountDeletionEvidence.exists({ userId: activeEvUser._id }));
  assert.ok(await AccountDeletionEvidence.exists({ userId: deletingEvUser._id }));

  // Repeated recovery is harmless and preserves existing Users' evidence
  await resumeDeletingAccounts(strictOpts);
  assert.equal(await AccountDeletionEvidence.exists({ userId: orphanUser._id }), null);
  assert.ok(await AccountDeletionEvidence.exists({ userId: activeEvUser._id }));
  assert.ok(await AccountDeletionEvidence.exists({ userId: deletingEvUser._id }));
  assert.equal(await Video.exists({ _id: orphanVid._id }), null);
});

test.after(async () => {
  await rm(suiteStorageRoot, { recursive: true, force: true });
});
