import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';

const databaseName = `clipforge_t03_test_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${databaseName}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');
const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { Video, PermissionRecord, VideoDeletionJournal, IngestOutbox } = await import('../src/models/media.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot, quarantineRoot, createUpload, assertStoredPath,
  assertQuarantinePath, quarantinePath, saveImportedVideo } = await import('../src/modules/videos/videos.storage.js');
const { createVideoRouter } = await import('../src/modules/videos/videos.routes.js');
const { discoverUnjournaledUploads } = await import('../src/modules/videos/videos.orphans.js');
const { errorHandler } = await import('../src/middleware/errorHandler.js');

function testApp(options = {}) {
  const instance = express();
  instance.use(express.json());
  instance.use('/api/videos', createVideoRouter(options));
  instance.use(errorHandler);
  return instance;
}

async function withUser(callback) {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    const user = await User.create({ email: `${randomUUID()}@example.test`, passwordHash: 'hash', name: 'Owner' });
    const token = await signAccessToken(user._id);
    return await callback({ user, token });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
}

async function sampleBytes() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'clipforge-t03-'));
  const sample = path.join(directory, 'sample.mp4');
  try {
    await promisify(execFile)('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10',
      '-t', '1', '-c:v', 'mpeg4', '-y', sample,
    ], { timeout: 10000 });
    return await readFile(sample);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function sendUpload(instance, token, video) {
  const bytes = video || await sampleBytes();
  return request(instance).post('/api/videos').set('Authorization', `Bearer ${token}`)
    .field('title', 'Test video').field('type', 'licensed')
    .field('evidenceNote', 'Generated test footage dedicated to CC0')
    .attach('video', bytes, 'sample.mp4');
}

async function assertNoNewFiles(before) {
  assert.deepEqual((await readdir(mediaRoot)).sort(), before.sort());
}

test('URL imports require authentication, enabled flag, licensed permission and boolean attestation', async () => {
  const sourceUrl = 'https://youtu.be/aBcdEf12_3-';
  const body = { title: 'Licensed fixture', type: 'licensed', sourceUrl, attested: true };
  let starts = 0;
  const download = async () => { starts++; throw new Error('Unexpected downloader'); };
  const disabled = testApp({ importEnabled: () => false, download });
  await request(disabled).post('/api/videos/import').send(body).expect(401);
  await withUser(async ({ token }) => {
    const post = (instance, input) => request(instance).post('/api/videos/import')
      .set('Authorization', 'Bearer ' + token).send(input);
    await post(disabled, body).expect(403);
    const enabled = testApp({ importEnabled: () => true, download });
    await post(enabled, { ...body, type: 'none' }).expect(400);
    await post(enabled, { ...body, type: 'commentary_transformative_claim' }).expect(400);
    await post(enabled, { ...body, attested: 'true' }).expect(400);
    await post(enabled, body).expect(429);
    await post(testApp({ importEnabled: () => true, download }), { ...body, sourceUrl: 'https://example.test/' }).expect(400);
    assert.equal(starts, 0);
  });
});

test('licensed URL import uses shared ingest, scopes ownership and rolls back a failed outbox acknowledgment', async () => {
  await withUser(async ({ user, token }) => {
    const bytes = await sampleBytes();
    const body = { title: 'Licensed fixture', type: 'licensed', sourceUrl: 'https://youtu.be/aBcdEf12_3-', attested: true };
    const canonical = 'https://www.youtube.com/watch?v=aBcdEf12_3-';
    const importedPaths = [];
    const instance = testApp({ importEnabled: () => true, async download(url, signal, userId) {
      assert.equal(url, canonical);
      const file = await saveImportedVideo([bytes], bytes.length, signal, userId);
      importedPaths.push(file.path);
      return file;
    } });
    const post = () => request(instance).post('/api/videos/import').set('Authorization', 'Bearer ' + token).send(body);
    const imported = await post().expect(201);
    const videoId = imported.body.video._id;
    try {
      assert.equal(imported.body.video.sourceType, 'url');
      assert.equal(imported.body.video.sourceUrl, canonical);
      assert.equal(imported.body.permission.attestedBy, String(user._id));
      assert.equal(imported.body.permission.type, 'licensed');
      assert(await IngestOutbox.exists({ userId: user._id, videoId }));
      const other = await User.create({ email: randomUUID() + '@example.test', passwordHash: 'hash', name: 'Other owner' });
      await request(instance).get('/api/videos/' + videoId).set('Authorization', 'Bearer ' + await signAccessToken(other._id)).expect(404);
      const create = IngestOutbox.create;
      IngestOutbox.create = async (...args) => { await create.apply(IngestOutbox, args); throw new Error('Lost acknowledgment'); };
      try { await post().expect(500); }
      finally { IngestOutbox.create = create; }
      assert.equal(await IngestOutbox.countDocuments({ userId: user._id }), 1);
      assert.equal(await Video.countDocuments({ userId: user._id }), 1);
      assert.equal(await PermissionRecord.countDocuments({ userId: user._id }), 1);
      assert.equal(await VideoDeletionJournal.countDocuments({ userId: user._id }), 0);
      assert.equal(importedPaths.length, 2);
      await assert.rejects(stat(importedPaths[1]), { code: 'ENOENT' });
    } finally { await request(instance).delete('/api/videos/' + videoId).set('Authorization', 'Bearer ' + token).expect(204); }
    await assert.rejects(stat(importedPaths[0]), { code: 'ENOENT' });
  });
});

async function waitUntil(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for upload cleanup');
}

async function multiFileVideo(token, userId) {
  const uploaded = await sendUpload(app, token);
  assert.equal(uploaded.status, 201);
  const { _id: videoId, filePath } = uploaded.body.video;
  const proxyPath = path.join(mediaRoot, `${randomUUID()}.mp4`);
  const thumbPath = path.join(mediaRoot, `${randomUUID()}.webm`);
  await copyFile(filePath, proxyPath);
  await copyFile(filePath, thumbPath);
  await Video.updateOne({ _id: videoId, userId }, { $set: { proxyPath, thumbPath } });
  return { videoId, paths: [filePath, proxyPath, thumbPath] };
}

async function makeAbandonedJournal(userId, videoId, paths, crashPoint) {
  const operationId = randomUUID();
  const quarantineFiles = paths.map((original) => ({ original,
    quarantine: quarantinePath(original, operationId) }));
  const journal = await VideoDeletionJournal.create({ userId, videoId, operationId,
    operationType: 'delete', videoSnapshot: await Video.findOne({ _id: videoId, userId }).lean(),
    permissionSnapshots: await PermissionRecord.find({ userId, videoId }).lean(),
    filePaths: paths, quarantineFiles, leaseToken: 'crashed-worker', leaseUntil: new Date(0),
    attemptToken: randomUUID(), stage: 'prepared' });
  await fs.promises.mkdir(path.dirname(quarantineFiles[0].quarantine), { recursive: true });
  await fs.promises.rename(paths[0], quarantineFiles[0].quarantine);
  if (crashPoint !== 'first_move') {
    for (const file of quarantineFiles.slice(1)) await fs.promises.rename(file.original, file.quarantine);
    await VideoDeletionJournal.updateOne({ _id: journal._id, userId, videoId },
      { $set: { stage: 'quarantined' } });
  }
  if (['permission_deleted', 'video_deleted', 'partial_purge'].includes(crashPoint)) {
    await Video.updateOne({ _id: videoId, userId }, { $set: { status: 'deleting' } });
    await PermissionRecord.deleteMany({ userId, videoId });
  }
  if (['video_deleted', 'partial_purge'].includes(crashPoint)) {
    await Video.deleteOne({ _id: videoId, userId });
    await VideoDeletionJournal.updateOne({ _id: journal._id, userId, videoId },
      { $set: { stage: crashPoint === 'partial_purge' ? 'purging' : 'video_deleted' } });
  }
  if (crashPoint === 'partial_purge') await fs.promises.unlink(quarantineFiles[0].quarantine);
  return journal;
}

test('storage path guards reject traversal and a different operation directory', () => {
  const operationId = randomUUID();
  assert.throws(() => assertStoredPath(path.join(mediaRoot, '..', 'outside.mp4')));
  assert.throws(() => assertQuarantinePath(path.join(quarantineRoot, '..', 'outside.mp4'), operationId));
  assert.throws(() => assertQuarantinePath(
    path.join(quarantineRoot, randomUUID(), 'video.mp4'), operationId));
});

test('deleting one owner cannot quarantine a file referenced by another owner', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const other = await User.create({ email: `${randomUUID()}@example.test`,
      passwordHash: 'hash', name: 'Other' });
    const alias = `${mediaRoot}..${path.sep}uploads${path.sep}${path.basename(filePath)}`;
    const otherVideo = await Video.create({ userId: other._id, title: 'Shared path',
      sourceType: 'upload', filePath: alias });
    const rejected = await request(app).delete(`/api/videos/${id}`)
      .set('Authorization', `Bearer ${token}`).expect(409);
    assert.equal(rejected.body.error.code, 'SHARED_MEDIA_FILE');
    assert.equal(await Video.countDocuments({ _id: id, userId: user._id }), 1);
    assert.equal(await Video.countDocuments({ _id: otherVideo._id, userId: other._id }), 1);
    assert.ok((await stat(filePath)).size > 0);
    assert.equal(await VideoDeletionJournal.countDocuments({ userId: user._id, videoId: id }), 0);
    await Video.deleteOne({ _id: otherVideo._id, userId: other._id });
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('a new cross-owner reference during deletion blocks final purge', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: videoId, filePath } = uploaded.body.video;
    const other = await User.create({ email: `${randomUUID()}@example.test`,
      passwordHash: 'hash', name: 'Other' });
    let otherVideo;
    const instance = testApp({ renameFile: async (source, target) => {
      await fs.promises.rename(source, target);
      if (!otherVideo) {
        otherVideo = await Video.create({ userId: other._id, title: 'Concurrent shared path',
          sourceType: 'upload', filePath });
      }
    } });
    await request(instance).delete(`/api/videos/${videoId}`)
      .set('Authorization', `Bearer ${token}`).expect(500);
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId });
    assert.equal(journal.stage, 'purging');
    assert.equal(await Video.countDocuments({ _id: otherVideo._id, userId: other._id }), 1);
    assert.ok((await stat(journal.quarantineFiles[0].quarantine)).size > 0);
    await fs.promises.rename(journal.quarantineFiles[0].quarantine, filePath);
    assert.ok((await stat(filePath)).size > 0);
    assert.equal(await Video.countDocuments({ _id: videoId, userId: user._id }), 0);
    await VideoDeletionJournal.deleteOne({ _id: journal._id, userId: user._id, videoId });
    assert.equal(await Video.countDocuments({ _id: otherVideo._id, userId: other._id }), 1);
    await Video.deleteOne({ _id: otherVideo._id, userId: other._id });
    await rm(filePath, { force: true });
  });
});

test('orphan discovery lists only aged unreferenced files and never removes them', async () => {
  await withUser(async ({ token }) => {
    const orphan = path.join(mediaRoot, `${randomUUID()}.mp4`);
    const recent = path.join(mediaRoot, `${randomUUID()}.mp4`);
    await writeFile(orphan, Buffer.from('orphan'));
    await writeFile(recent, Buffer.from('recent'));
    try {
      const uploaded = await sendUpload(app, token);
      assert.equal(uploaded.status, 201);
      const referenced = uploaded.body.video.filePath;
      const aged = await discoverUnjournaledUploads({ graceMs: 0, now: Date.now() + 1000 });
      assert.ok(aged.some((file) => file.filePath === orphan));
      assert.ok(aged.some((file) => file.filePath === recent));
      assert.ok(!aged.some((file) => file.filePath === referenced));
      const protectedRecent = await discoverUnjournaledUploads({ graceMs: 60000 });
      assert.ok(!protectedRecent.some((file) => file.filePath === recent));
      assert.ok((await stat(orphan)).size > 0);
      await request(app).delete(`/api/videos/${uploaded.body.video._id}`)
        .set('Authorization', `Bearer ${token}`).expect(204);
    } finally {
      await rm(orphan, { force: true });
      await rm(recent, { force: true });
    }
  });
});

test('orphan discovery excludes a file held only by a recovery journal', async () => {
  await withUser(async ({ user }) => {
    const filePath = path.join(mediaRoot, `${randomUUID()}.mp4`);
    const videoId = new mongoose.Types.ObjectId();
    await writeFile(filePath, Buffer.from('journal-held'));
    try {
      await VideoDeletionJournal.create({ userId: user._id, videoId,
        operationType: 'upload_rollback', videoSnapshot: { _id: videoId, userId: user._id },
        filePaths: [filePath], stage: 'upload_rollback' });
      const candidates = await discoverUnjournaledUploads({ graceMs: 0, now: Date.now() + 1000 });
      assert.ok(!candidates.some((file) => file.filePath === filePath));
      assert.ok((await stat(filePath)).size > 0);
    } finally { await rm(filePath, { force: true }); }
  });
});

test('orphan discovery tolerates a removed entry at either stat and propagates other filesystem errors', async () => {
  await withUser(async () => {
    const paths = Array.from({ length: 3 }, () => path.join(mediaRoot, randomUUID() + '.mp4'));
    const [beforeFirst, beforeSecond, survivor] = paths;
    let secondReads = 0;
    try {
      for (const filePath of paths) await writeFile(filePath, 'orphan fixture');
      const now = Date.now() + 1000;
      const result = await discoverUnjournaledUploads({ graceMs: 0, now, async readInfo(filePath) {
        if (filePath === beforeFirst || (filePath === beforeSecond && ++secondReads === 2)) await rm(filePath);
        return fs.promises.lstat(filePath);
      } });
      assert.equal(secondReads, 2);
      assert.deepEqual(result.filter((row) => paths.includes(row.filePath)).map((row) => row.filePath), [survivor]);
      await assert.rejects(discoverUnjournaledUploads({ graceMs: 0, now, async readInfo(filePath) {
        if (filePath === survivor) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        return fs.promises.lstat(filePath);
      } }), { code: 'EACCES' });
      assert.equal((await stat(survivor)).size, 14);
    } finally {
      for (const filePath of paths) await rm(filePath, { force: true });
    }
  });
});

test('upload, permission, list, ownership and delete remove row and file', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'clipforge-t03-'));
  const sample = path.join(temp, 'self-generated.mp4');
  await promisify(execFile)('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10',
    '-t', '1', '-c:v', 'mpeg4', '-y', sample,
  ], { timeout: 10000 });
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    const a = await User.create({ email: 'video-a@example.test', passwordHash: 'hash', name: 'A' });
    const b = await User.create({ email: 'video-b@example.test', passwordHash: 'hash', name: 'B' });
    const tokenA = await signAccessToken(a._id);
    const tokenB = await signAccessToken(b._id);
    const uploaded = await request(app).post('/api/videos')
      .set('Authorization', `Bearer ${tokenA}`)
      .field('title', 'Self generated licensed sample').field('type', 'licensed')
      .field('evidenceNote', 'Synthetic test pattern generated for this test and dedicated to CC0')
      .field('creatorName', 'Test owner').attach('video', await readFile(sample), 'self-generated.mp4')
      .expect(201);
    const id = uploaded.body.video._id;
    const filePath = uploaded.body.video.filePath;
    assert.equal(uploaded.body.video.meta.width, 160);
    assert.equal(uploaded.body.permission.type, 'licensed');
    assert.ok((await stat(filePath)).size > 0);
    const listA = await request(app).get('/api/videos?search=Self').set('Authorization', `Bearer ${tokenA}`).expect(200);
    assert.equal(listA.body.total, 1);
    assert.ok(listA.body.storageBytes > 0);
    const listB = await request(app).get('/api/videos').set('Authorization', `Bearer ${tokenB}`).expect(200);
    assert.equal(listB.body.total, 0);
    await request(app).get(`/api/videos/${id}`).set('Authorization', `Bearer ${tokenB}`).expect(404);
    await request(app).post(`/api/videos/${id}/permission`).set('Authorization', `Bearer ${tokenB}`)
      .send({ type: 'licensed' }).expect(404);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${tokenB}`).expect(404);
    const updated = await request(app).post(`/api/videos/${id}/permission`)
      .set('Authorization', `Bearer ${tokenA}`).send({ type: 'licensed', evidenceNote: 'Owner license' }).expect(200);
    assert.equal(updated.body.permission.type, 'licensed');
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${tokenA}`).expect(204);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${tokenA}`).expect(404);
    assert.equal(await Video.countDocuments({ _id: id, userId: a._id }), 0);
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: a._id }), 0);
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await rm(temp, { recursive: true, force: true });
  }
});

test('invalid media is rejected and removed from storage', async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  try {
    const before = await readdir(mediaRoot);
    const user = await User.create({ email: 'invalid@example.test', passwordHash: 'hash', name: 'Invalid' });
    const token = await signAccessToken(user._id);
    await request(app).post('/api/videos').set('Authorization', `Bearer ${token}`)
      .field('title', 'Invalid').field('type', 'self-recorded')
      .attach('video', Buffer.from('not video'), 'fake.mp4').expect(400);
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    assert.deepEqual(await readdir(mediaRoot), before);
  } finally {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
});

test('missing permission type rejects upload without a row or file', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    await request(app).post('/api/videos').set('Authorization', `Bearer ${token}`)
      .field('title', 'No permission').attach('video', await sampleBytes(), 'sample.mp4').expect(400);
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('permission creation failure rolls back the video row and file', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const original = PermissionRecord.create;
    PermissionRecord.create = async () => { throw new Error('Injected permission create failure'); };
    try { await sendUpload(app, token).then((response) => assert.equal(response.status, 500)); }
    finally { PermissionRecord.create = original; }
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('permission deletion failure during upload rollback retains the row, file and recovery journal', async () => {
  await withUser(async ({ user, token }) => {
    const originalCreate = PermissionRecord.create;
    const originalDelete = PermissionRecord.deleteMany;
    PermissionRecord.create = async () => { throw new Error('Injected permission create failure'); };
    PermissionRecord.deleteMany = async () => { throw new Error('Injected rollback permission delete failure'); };
    try { await sendUpload(app, token).then((response) => assert.equal(response.status, 500)); }
    finally { PermissionRecord.create = originalCreate; PermissionRecord.deleteMany = originalDelete; }
    const video = await Video.findOne({ userId: user._id });
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: video._id });
    assert.equal(journal.operationType, 'upload_rollback');
    assert.equal(journal.stage, 'upload_rollback');
    assert.ok(journal.operationId);
    assert.equal(journal.filePaths[0], video.filePath);
    assert.ok((await stat(video.filePath)).size > 0);
    await rm(video.filePath, { force: true });
  });
});

test('Video deletion failure during upload rollback preserves its only file', async () => {
  await withUser(async ({ user, token }) => {
    const originalCreate = PermissionRecord.create;
    const originalDelete = Video.deleteOne;
    PermissionRecord.create = async () => { throw new Error('Injected permission create failure'); };
    Video.deleteOne = async () => { throw new Error('Injected rollback Video delete failure'); };
    try { await sendUpload(app, token).then((response) => assert.equal(response.status, 500)); }
    finally { PermissionRecord.create = originalCreate; Video.deleteOne = originalDelete; }
    const video = await Video.findOne({ userId: user._id });
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: video._id });
    assert.equal(journal.operationType, 'upload_rollback');
    assert.equal(await PermissionRecord.countDocuments({ userId: user._id, videoId: video._id }), 0);
    assert.ok((await stat(video.filePath)).size > 0);
    await rm(video.filePath, { force: true });
  });
});

test('upload journal creation failure removes an unreferenced file before database writes', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const original = VideoDeletionJournal.create;
    VideoDeletionJournal.create = async () => { throw new Error('Injected upload journal creation failure'); };
    try { await sendUpload(app, token).then((response) => assert.equal(response.status, 500)); }
    finally { VideoDeletionJournal.create = original; }
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    assert.equal(await PermissionRecord.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('upload journal update failure retains the Video row and its file for offline recovery', async () => {
  await withUser(async ({ user, token }) => {
    const originalCreate = PermissionRecord.create;
    const originalUpdate = VideoDeletionJournal.updateOne;
    PermissionRecord.create = async () => { throw new Error('Injected permission creation failure'); };
    VideoDeletionJournal.updateOne = async () => { throw new Error('Injected upload journal update failure'); };
    try { await sendUpload(app, token).then((response) => assert.equal(response.status, 500)); }
    finally { PermissionRecord.create = originalCreate; VideoDeletionJournal.updateOne = originalUpdate; }
    const video = await Video.findOne({ userId: user._id });
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: video._id });
    assert.equal(journal.operationType, 'upload_rollback');
    assert.equal(journal.stage, 'prepared');
    assert.ok((await stat(video.filePath)).size > 0);
    await rm(video.filePath, { force: true });
  });
});

test('upload rollback removes the durably inserted outbox and leaves unrelated outboxes intact', async (t) => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const create = IngestOutbox.create.bind(IngestOutbox);
    let uploaded;
    let unrelated;
    t.mock.method(IngestOutbox, 'create', async (fields) => {
      uploaded = await create(fields);
      unrelated = await create([
        { ...fields, userId: new mongoose.Types.ObjectId() },
        { ...fields, videoId: new mongoose.Types.ObjectId() },
      ]);
      throw new Error('Injected failure after durable outbox insertion');
    });

    assert.equal((await sendUpload(app, token)).status, 500);
    const scope = { userId: user._id, videoId: uploaded.videoId };
    assert.equal(await Video.exists({ userId: scope.userId, _id: scope.videoId }), null);
    assert.equal(await PermissionRecord.exists(scope), null);
    assert.equal(await IngestOutbox.exists(scope), null);
    assert.equal(await VideoDeletionJournal.exists(scope), null);
    await assertNoNewFiles(before);
    for (const { _id, userId, videoId } of unrelated) {
      assert.ok(await IngestOutbox.exists({ _id, userId, videoId }));
    }
  });
});

for (const [label, deleteOutbox] of [
  ['fails', async () => { throw new Error('Injected outbox cleanup failure'); }],
  ['reports success without removing the row', async () => ({ acknowledged: true, deletedCount: 1 })],
]) {
  test(`upload rollback preserves the file and journal when outbox cleanup ${label}`, async (t) => {
    await withUser(async ({ user, token }) => {
      const create = IngestOutbox.create.bind(IngestOutbox);
      let uploaded;
      t.mock.method(IngestOutbox, 'create', async (fields) => {
        uploaded = await create(fields);
        throw new Error('Injected failure after durable outbox insertion');
      });
      t.mock.method(IngestOutbox, 'deleteMany', deleteOutbox);

      assert.equal((await sendUpload(app, token)).status, 500);
      assert.equal(IngestOutbox.deleteMany.mock.callCount(), 1);
      const scope = { userId: user._id, videoId: uploaded.videoId };
      const journal = await VideoDeletionJournal.findOne({ ...scope, operationType: 'upload_rollback' });
      assert.equal(journal.stage, 'upload_rollback');
      try {
        assert.ok(await IngestOutbox.exists(scope));
        assert.ok((await stat(journal.filePaths[0])).size > 0);
      } finally {
        await rm(journal.filePaths[0], { force: true });
      }
    });
  });
}

test('ambiguous upload journal removal preserves the accepted video, permission, outbox and file', async (t) => {
  await withUser(async ({ user, token }) => {
    const deleteJournal = VideoDeletionJournal.deleteOne.bind(VideoDeletionJournal);
    let scope;
    t.mock.method(VideoDeletionJournal, 'deleteOne', async (filter) => {
      const result = await deleteJournal(filter);
      assert.equal(result.deletedCount, 1);
      scope = { userId: user._id, videoId: filter.videoId };
      throw new Error('Injected failure after journal removal committed');
    });
    const deleteOutbox = t.mock.method(IngestOutbox, 'deleteMany');

    assert.equal((await sendUpload(app, token)).status, 500);
    const video = await Video.findOne({ userId: scope.userId, _id: scope.videoId });
    assert.ok(video);
    try {
      assert.equal(deleteOutbox.mock.callCount(), 0);
      assert.ok(await PermissionRecord.exists({ ...scope, _id: video.permissionId }));
      assert.ok(await IngestOutbox.exists(scope));
      assert.ok((await stat(video.filePath)).size > 0);
      assert.equal(await VideoDeletionJournal.exists(scope), null);
    } finally {
      await rm(video.filePath, { force: true });
    }
  });
});

test('oversized upload returns 413 with no row or partial file', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const instance = testApp({ uploadMiddleware: createUpload({ maxBytes: 100 }) });
    await sendUpload(instance, token).then((response) => assert.equal(response.status, 413));
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('other Multer rejection leaves no file or row', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    await request(app).post('/api/videos').set('Authorization', `Bearer ${token}`)
      .field('title', 'Unexpected').field('type', 'licensed')
      .attach('wrong-field', await sampleBytes(), 'sample.mp4').expect(400);
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('failed disk write removes its partial file', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const createWriteStream = (filePath) => {
      const output = fs.createWriteStream(filePath);
      output.once('open', () => output.destroy(new Error('Injected write failure')));
      return output;
    };
    const instance = testApp({ uploadMiddleware: createUpload({ createWriteStream }) });
    await sendUpload(instance, token).then((response) => assert.equal(response.status, 500));
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    await assertNoNewFiles(before);
  });
});

test('ENOSPC upload returns 507 and removes partial file and durable upload claim without accepting a Video', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const createWriteStream = filePath => {
      const output = fs.createWriteStream(filePath);
      output.once('open', () => output.destroy(Object.assign(new Error('disk full'), { code: 'ENOSPC' })));
      return output;
    };
    const instance = testApp({ uploadMiddleware: createUpload({ createWriteStream }) });
    const result = await sendUpload(instance, token);
    assert.equal(result.status, 507);
    assert.equal(result.body.error.code, 'INSUFFICIENT_STORAGE');
    assert.equal(await Video.countDocuments({ userId: user._id }), 0);
    assert.equal(await User.exists({ _id: user._id, accountOperations: { $elemMatch: { kind: 'upload' } } }), null);
    await assertNoNewFiles(before);
  });
});

test('interrupted multipart upload removes its partial file', async () => {
  await withUser(async ({ user, token }) => {
    const before = await readdir(mediaRoot);
    const server = testApp().listen(0, '127.0.0.1');
    let uploadRequest;
    try {
      await new Promise((resolve) => server.once('listening', resolve));
      const boundary = `clipforge${randomUUID().replaceAll('-', '')}`;
      uploadRequest = http.request({ hostname: '127.0.0.1', port: server.address().port,
        path: '/api/videos', method: 'POST', headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        } });
      uploadRequest.on('error', () => {});
      uploadRequest.write(`--${boundary}\r\nContent-Disposition: form-data; name="video"; filename="partial.mp4"\r\nContent-Type: video/mp4\r\n\r\n`);
      uploadRequest.write(Buffer.alloc(4096, 1));
      await waitUntil(async () => (await readdir(mediaRoot)).length > before.length);
      const currentFile = (await readdir(mediaRoot)).find((name) => !before.includes(name));
      const candidates = await discoverUnjournaledUploads({ graceMs: 0, now: Date.now() + 1000 });
      assert.ok(!candidates.some((item) => item.filePath === path.join(mediaRoot, currentFile)));
      const tracked = await User.exists({_id:user._id,accountOperations:{$elemMatch:{kind:'upload',file:currentFile}}});
      assert.ok(tracked);
      uploadRequest.destroy();
      await waitUntil(async () => (await readdir(mediaRoot)).length === before.length);
      assert.ok(await User.exists({_id:user._id,'accountOperations.kind':'http:POST'}));
      assert.equal(await Video.countDocuments({ userId: user._id }), 0);
      await assertNoNewFiles(before);
    } finally {
      uploadRequest?.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test('journal creation failure leaves video, permission and file untouched', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = VideoDeletionJournal.create;
    VideoDeletionJournal.create = async () => { throw new Error('Injected journal create failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { VideoDeletionJournal.create = original; }
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 1);
    assert.ok((await stat(filePath)).size > 0);
    assert.equal(await VideoDeletionJournal.countDocuments({ videoId: id, userId: user._id }), 0);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('one deletion journal is unique per owner and video', async () => {
  await withUser(async ({ user, token }) => {
    const video = await Video.create({ userId: user._id, title: 'Unique journal', sourceType: 'upload' });
    const fields = { userId: user._id, videoId: video._id,
      videoSnapshot: video.toObject(), permissionSnapshots: [], filePaths: [] };
    const original = PermissionRecord.deleteMany;
    PermissionRecord.deleteMany = async () => { throw new Error('Injected deletion failure'); };
    try {
      await request(app).delete(`/api/videos/${video._id}`)
        .set('Authorization', `Bearer ${token}`).expect(500);
    } finally { PermissionRecord.deleteMany = original; }
    await assert.rejects(VideoDeletionJournal.create(fields), { code: 11000 });
  });
});

test('journal update failure leaves data intact and the same owner can retry', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = VideoDeletionJournal.updateOne;
    VideoDeletionJournal.updateOne = async () => { throw new Error('Injected journal update failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { VideoDeletionJournal.updateOne = original; }
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 1);
    assert.ok((await stat(filePath)).size > 0);
    const journal = await VideoDeletionJournal.findOne({ videoId: id, userId: user._id });
    assert.equal(journal.attempts, 0);
    await VideoDeletionJournal.updateOne({ _id: journal._id, userId: user._id, videoId: id },
      { $set: { leaseUntil: new Date(0) } });
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('permission deletion failure keeps file and restores prior status', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = PermissionRecord.deleteMany;
    PermissionRecord.deleteMany = async () => { throw new Error('Injected permission deletion failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { PermissionRecord.deleteMany = original; }
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 1);
    assert.ok((await stat(filePath)).size > 0);
    const journal = await VideoDeletionJournal.findOne({ videoId: id, userId: user._id });
    assert.equal(journal.attempts, 1);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('Video deletion failure restores permission and file for retry', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = Video.deleteOne;
    let calls = 0;
    Video.deleteOne = (...args) => (++calls === 1
      ? Promise.reject(new Error('Injected Video deletion failure')) : original.apply(Video, args));
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = original; }
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 1);
    assert.ok((await stat(filePath)).size > 0);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('partial multi-file quarantine failure restores every original before database deletion', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId, paths } = await multiFileVideo(token, user._id);
    let moves = 0;
    const instance = testApp({ renameFile: (source, target) => {
      moves++;
      return moves === 2 ? Promise.reject(new Error('Injected second quarantine failure')) :
        fs.promises.rename(source, target);
    } });
    await request(instance).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(500);
    assert.equal(await Video.countDocuments({ _id: videoId, userId: user._id }), 1);
    assert.equal(await PermissionRecord.countDocuments({ videoId, userId: user._id }), 1);
    const journal = await VideoDeletionJournal.findOne({ videoId, userId: user._id });
    assert.equal(journal.attempts, 1);
    for (const file of journal.quarantineFiles) {
      assert.ok((await stat(file.original)).size > 0);
      await assert.rejects(stat(file.quarantine), { code: 'ENOENT' });
    }
    await request(instance).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
    for (const filePath of paths) await assert.rejects(stat(filePath), { code: 'ENOENT' });
  });
});

test('database failure after multi-file quarantine restores records and all files', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId, paths } = await multiFileVideo(token, user._id);
    const original = Video.deleteOne;
    Video.deleteOne = async () => { throw new Error('Injected multi-file database failure'); };
    try { await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = original; }
    assert.equal((await Video.findOne({ _id: videoId, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ videoId, userId: user._id }), 1);
    for (const filePath of paths) assert.ok((await stat(filePath)).size > 0);
    await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('file restoration failure preserves quarantine and journal for another attempt', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId } = await multiFileVideo(token, user._id);
    const originalDelete = Video.deleteOne;
    Video.deleteOne = async () => { throw new Error('Injected database failure'); };
    const instance = testApp({ renameFile: (source, target) => {
      if (source.includes(`${path.sep}quarantine${path.sep}`)) {
        return Promise.reject(new Error('Injected restore failure'));
      }
      return fs.promises.rename(source, target);
    } });
    try { await request(instance).delete(`/api/videos/${videoId}`)
      .set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = originalDelete; }
    const journal = await VideoDeletionJournal.findOne({ videoId, userId: user._id });
    assert.equal(journal.attempts, 1);
    assert.equal(await Video.countDocuments({ _id: videoId, userId: user._id }), 1);
    for (const file of journal.quarantineFiles) {
      assert.ok((await stat(file.quarantine)).size > 0);
      await assert.rejects(stat(file.original), { code: 'ENOENT' });
    }
    await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('multi-file final purge failure retains remaining quarantine files without restoring database', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId } = await multiFileVideo(token, user._id);
    let unlinks = 0;
    const instance = testApp({ unlinkFile: (filePath) => {
      unlinks++;
      return unlinks === 2 ? Promise.reject(new Error('Injected second purge failure')) :
        fs.promises.unlink(filePath);
    } });
    await request(instance).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(500);
    const journal = await VideoDeletionJournal.findOne({ videoId, userId: user._id });
    assert.equal(journal.stage, 'purging');
    assert.equal(await Video.countDocuments({ _id: videoId, userId: user._id }), 0);
    assert.equal(await PermissionRecord.countDocuments({ videoId, userId: user._id }), 0);
    await assert.rejects(stat(journal.quarantineFiles[0].quarantine), { code: 'ENOENT' });
    assert.ok((await stat(journal.quarantineFiles[1].quarantine)).size > 0);
    await request(instance).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
    assert.equal(await VideoDeletionJournal.countDocuments({ videoId, userId: user._id }), 0);
  });
});

test('repeated recovery attempts keep all required files until deletion completes', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId, paths } = await multiFileVideo(token, user._id);
    const original = Video.deleteOne;
    let calls = 0;
    Video.deleteOne = (...args) => (++calls <= 2 ?
      Promise.reject(new Error('Injected repeated database failure')) : original.apply(Video, args));
    try {
      for (let attempt = 1; attempt <= 2; attempt++) {
        await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(500);
        assert.equal(await Video.countDocuments({ _id: videoId, userId: user._id }), 1);
        assert.equal(await PermissionRecord.countDocuments({ videoId, userId: user._id }), 1);
        for (const filePath of paths) assert.ok((await stat(filePath)).size > 0);
      }
    } finally { Video.deleteOne = original; }
    const journal = await VideoDeletionJournal.findOne({ videoId, userId: user._id });
    assert.equal(journal.attempts, 2);
    await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

for (const [crashPoint, label] of [
  ['first_move', 'first quarantine move'],
  ['all_moves', 'all quarantine moves before database deletion'],
  ['permission_deleted', 'PermissionRecord deletion'],
  ['video_deleted', 'database deletion before purging stage'],
  ['partial_purge', 'first final purge'],
]) {
  test(`simulated crash after ${label} remains sealed for repeated offline recovery`, async () => {
    await withUser(async ({ user, token }) => {
      const { videoId, paths } = await multiFileVideo(token, user._id);
      const journal = await makeAbandonedJournal(user._id, videoId, paths, crashPoint);
      try {
        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await request(app).delete(`/api/videos/${videoId}`)
            .set('Authorization', `Bearer ${token}`).expect(409);
          assert.equal(response.body.error.code, 'NEEDS_RECOVERY');
        }
        const unchanged = await VideoDeletionJournal.findOne({ _id: journal._id,
          userId: user._id, videoId });
        assert.equal(unchanged.stage, crashPoint === 'first_move' ? 'prepared' :
          crashPoint === 'video_deleted' ? 'video_deleted' :
            crashPoint === 'partial_purge' ? 'purging' : 'quarantined');
        assert.equal(unchanged.attempts, 0);
        assert.ok(unchanged.attemptToken);
        const videoStillExists = await Video.exists({ _id: videoId, userId: user._id });
        if (crashPoint === 'video_deleted' || crashPoint === 'partial_purge') {
          assert.equal(videoStillExists, null);
        } else {
          assert.ok(videoStillExists);
          for (const file of unchanged.quarantineFiles) {
            const originalExists = await stat(file.original).then(() => true, () => false);
            const quarantineExists = await stat(file.quarantine).then(() => true, () => false);
            assert.ok(originalExists || quarantineExists);
          }
        }
      } finally {
        for (const file of journal.quarantineFiles) {
          await rm(file.original, { force: true });
          await rm(file.quarantine, { force: true });
        }
        await rmdir(path.dirname(journal.quarantineFiles[0].quarantine));
      }
    });
  });
}

test('Video deletion that succeeds then reports an error restores all records and files', async () => {
  await withUser(async ({ user, token }) => {
    const { videoId, paths } = await multiFileVideo(token, user._id);
    const original = Video.deleteOne;
    let injected = false;
    Video.deleteOne = async function (...args) {
      const result = await original.apply(this, args);
      if (!injected) { injected = true; throw new Error('Injected ambiguous Video deletion'); }
      return result;
    };
    try { await request(app).delete(`/api/videos/${videoId}`)
      .set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = original; }
    assert.equal(injected, true);
    assert.equal((await Video.findOne({ _id: videoId, userId: user._id })).status, 'uploaded');
    assert.equal(await PermissionRecord.countDocuments({ userId: user._id, videoId }), 1);
    for (const filePath of paths) assert.ok((await stat(filePath)).size > 0);
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId });
    assert.equal(journal.attempts, 1);
    await request(app).delete(`/api/videos/${videoId}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('final purge failure keeps cleanup journal and retry finishes deletion', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    let calls = 0;
    const unlinkFile = (file) => (++calls === 1
      ? Promise.reject(new Error('Injected unlink failure')) : fs.promises.unlink(file));
    const instance = testApp({ unlinkFile });
    await request(instance).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500);
    assert.equal(await Video.countDocuments({ _id: id, userId: user._id }), 0);
    const visible = await request(instance).get('/api/videos').set('Authorization', `Bearer ${token}`).expect(200);
    assert.equal(visible.body.videos.find((video) => video._id === id), undefined);
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 0);
    const journal = await VideoDeletionJournal.findOne({ videoId: id, userId: user._id });
    assert.equal(journal.stage, 'purging');
    assert.ok((await stat(journal.quarantineFiles[0].quarantine)).size > 0);
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
    await request(instance).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
  });
});

test('journal removal failure retries safely after records and file are gone', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = VideoDeletionJournal.deleteOne;
    let calls = 0;
    VideoDeletionJournal.deleteOne = (...args) => (++calls === 1
      ? Promise.reject(new Error('Injected journal removal failure')) : original.apply(VideoDeletionJournal, args));
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { VideoDeletionJournal.deleteOne = original; }
    assert.equal(await Video.countDocuments({ _id: id, userId: user._id }), 0);
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 0);
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
    assert.equal((await VideoDeletionJournal.findOne({ videoId: id, userId: user._id })).stage, 'files_deleted');
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
    assert.equal(await VideoDeletionJournal.countDocuments({ videoId: id, userId: user._id }), 0);
  });
});

test('compensation failure retains journal and retry does not duplicate permissions', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const originalDelete = Video.deleteOne;
    const originalRestore = PermissionRecord.insertMany;
    Video.deleteOne = async () => { throw new Error('Injected Video deletion failure'); };
    PermissionRecord.insertMany = async () => { throw new Error('Injected compensation failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = originalDelete; PermissionRecord.insertMany = originalRestore; }
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'deleting');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 0);
    assert.ok((await stat(filePath)).size > 0);
    const journal = await VideoDeletionJournal.findOne({ videoId: id, userId: user._id });
    assert.equal(journal.attempts, 1);
    assert.equal(journal.permissionSnapshots.length, 1);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 0);
  });
});

test('forged permission snapshot cannot reassign another user record', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const other = await User.create({ email: `${randomUUID()}@example.test`, passwordHash: 'hash', name: 'Other' });
    const otherVideoId = new mongoose.Types.ObjectId();
    const otherPermission = await PermissionRecord.create({ userId: other._id,
      videoId: otherVideoId, type: 'self-recorded' });
    const originalPermissionDelete = PermissionRecord.deleteMany;
    PermissionRecord.deleteMany = async () => { throw new Error('Injected first deletion failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { PermissionRecord.deleteMany = originalPermissionDelete; }
    await VideoDeletionJournal.updateOne({ userId: user._id, videoId: id },
      { $set: { permissionSnapshots: [{ ...otherPermission.toObject(), userId: user._id, videoId: id }] } });
    const original = Video.deleteOne;
    Video.deleteOne = async () => { throw new Error('Injected Video delete failure'); };
    try { await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500); }
    finally { Video.deleteOne = original; }
    const unchanged = await PermissionRecord.findOne({ _id: otherPermission._id, userId: other._id,
      videoId: otherVideoId });
    assert.equal(unchanged.type, 'self-recorded');
    assert.equal(await PermissionRecord.countDocuments({ videoId: id, userId: user._id }), 0);
    assert.equal((await VideoDeletionJournal.findOne({ videoId: id, userId: user._id })).attempts, 2);
    assert.ok((await stat(filePath)).size > 0);
    await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(204);
  });
});

test('active journal blocks deletion and abandoned journal needs manual recovery', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    await VideoDeletionJournal.create({ userId: user._id, videoId: id,
      videoSnapshot: await Video.findOne({ _id: id, userId: user._id }).lean(),
      permissionSnapshots: await PermissionRecord.find({ videoId: id, userId: user._id }).lean(),
      filePaths: [filePath], leaseToken: 'another-request', leaseUntil: new Date(Date.now() + 30000) });
    const active = await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(409);
    assert.equal(active.body.error.code, 'DELETE_IN_PROGRESS');
    assert.ok((await stat(filePath)).size > 0);
    await VideoDeletionJournal.updateOne({ videoId: id, userId: user._id },
      { $set: { leaseUntil: new Date(0), attemptToken: 'stale-attempt' } });
    const abandoned = await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(409);
    assert.equal(abandoned.body.error.code, 'NEEDS_RECOVERY');
    assert.equal((await VideoDeletionJournal.findOne({ videoId: id, userId: user._id })).attemptToken, 'stale-attempt');
    assert.ok((await stat(filePath)).size > 0);
    await rm(filePath, { force: true });
  });
});

test('lease loss returns 409 without compensation or later destructive writes', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id } = uploaded.body.video;
    const originalUpdate = Video.updateOne;
    const originalPermissionDelete = PermissionRecord.deleteMany;
    const originalPermissionRestore = PermissionRecord.insertMany;
    const originalVideoDelete = Video.deleteOne;
    let stolen = false;
    let videoUpdates = 0;
    let admissionUpdates = 0;
    let updatesAfterLeaseLoss = 0;
    let permissionDeletes = 0;
    let permissionRestores = 0;
    let videoDeletes = 0;
    let unlinks = 0;
    Video.updateOne = async function (...args) {
      if (stolen) updatesAfterLeaseLoss++;
      if (args[1]?.$set?.sourceAdmission || args[1]?.$unset?.sourceAdmission) {
        assert.equal(String(args[0].userId), String(user._id));
        assert.equal(String(args[0]._id), id);
        assert.deepEqual(Object.keys(args[1]), [args[1].$set ? '$set' : '$unset']);
        assert.deepEqual(Object.keys(args[1].$set ?? args[1].$unset), ['sourceAdmission']);
        admissionUpdates++;
      } else videoUpdates++;
      const result = await originalUpdate.apply(this, args);
      if (!stolen && args[1]?.$set?.status === 'deleting') {
        stolen = true;
        const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: id });
        await VideoDeletionJournal.updateOne({ _id: journal._id, userId: user._id,
          videoId: id, leaseToken: journal.leaseToken },
        { $set: { leaseToken: 'other-worker', lastError: 'other worker state' } });
      }
      return result;
    };
    PermissionRecord.deleteMany = async () => { permissionDeletes++; throw new Error('Unexpected permission delete'); };
    PermissionRecord.insertMany = async () => { permissionRestores++; throw new Error('Unexpected permission restore'); };
    Video.deleteOne = async () => { videoDeletes++; throw new Error('Unexpected Video delete'); };
    const instance = testApp({ unlinkFile: async (file) => {
      unlinks++;
      return fs.promises.unlink(file);
    } });
    let response;
    try {
      response = await request(instance).delete(`/api/videos/${id}`)
        .set('Authorization', `Bearer ${token}`).expect(409);
    } finally {
      Video.updateOne = originalUpdate;
      PermissionRecord.deleteMany = originalPermissionDelete;
      PermissionRecord.insertMany = originalPermissionRestore;
      Video.deleteOne = originalVideoDelete;
    }
    assert.equal(response.body.error.code, 'DELETE_IN_PROGRESS');
    assert.equal(stolen, true);
    assert.equal(videoUpdates, 1);
    assert.equal(admissionUpdates, 2);
    assert.equal(updatesAfterLeaseLoss, 0);
    assert.equal(permissionDeletes, 0);
    assert.equal(permissionRestores, 0);
    assert.equal(videoDeletes, 0);
    assert.equal(unlinks, 0);
    const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: id });
    assert.equal(journal.leaseToken, 'other-worker');
    assert.equal(journal.lastError, 'other worker state');
    assert.equal(journal.stage, 'quarantined');
    assert.equal(journal.attempts, 0);
    assert.ok(journal.attemptToken);
    assert.equal((await Video.findOne({ _id: id, userId: user._id })).status, 'deleting');
    assert.equal(await PermissionRecord.countDocuments({ userId: user._id, videoId: id }), 1);
    assert.ok((await stat(journal.quarantineFiles[0].quarantine)).size > 0);
    await VideoDeletionJournal.updateOne({ _id: journal._id, userId: user._id, videoId: id },
      { $set: { leaseUntil: new Date(0) } });
    const abandoned = await request(instance).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(409);
    assert.equal(abandoned.body.error.code, 'NEEDS_RECOVERY');
    await rm(journal.quarantineFiles[0].quarantine, { force: true });
  });
});

test('simultaneous DELETE requests cannot share a live journal lease', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id } = uploaded.body.video;
    let signalEntered;
    let releaseUnlink;
    const entered = new Promise((resolve) => { signalEntered = resolve; });
    const held = new Promise((resolve) => { releaseUnlink = resolve; });
    const instance = testApp({ unlinkFile: async (file) => {
      signalEntered();
      await held;
      return fs.promises.unlink(file);
    } });
    const first = request(instance).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`);
    const firstResult = first.then((response) => response);
    try {
      await Promise.race([entered, new Promise((resolve, reject) => {
        void resolve;
        setTimeout(() => reject(new Error('First DELETE did not reach file removal')), 3000);
      })]);
      await request(instance).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(409);
      const journal = await VideoDeletionJournal.findOne({ userId: user._id, videoId: id });
      assert.ok((await stat(journal.quarantineFiles[0].quarantine)).size > 0);
    } finally { releaseUnlink(); }
    assert.equal((await firstResult).status, 204);
    assert.equal(await Video.countDocuments({ _id: id, userId: user._id }), 0);
  });
});

test('five failed attempts prevent a sixth destructive attempt', async () => {
  await withUser(async ({ user, token }) => {
    const uploaded = await sendUpload(app, token);
    assert.equal(uploaded.status, 201);
    const { _id: id, filePath } = uploaded.body.video;
    const original = PermissionRecord.deleteMany;
    let calls = 0;
    PermissionRecord.deleteMany = async () => { calls++; throw new Error('Injected persistent failure'); };
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(500);
      }
      await request(app).delete(`/api/videos/${id}`).set('Authorization', `Bearer ${token}`).expect(409);
    } finally { PermissionRecord.deleteMany = original; }
    assert.equal(calls, 5);
    const journal = await VideoDeletionJournal.findOne({ videoId: id, userId: user._id });
    assert.equal(journal.attempts, 5);
    assert.equal(journal.stage, 'needs_review');
    assert.ok((await stat(filePath)).size > 0);
    await rm(filePath, { force: true });
  });
});

test('two owners upload the same filename independently', async () => {
  await withUser(async ({user,token}) => {
    const other = await User.create({email: randomUUID()+'@example.test', passwordHash:'hash',name:'Other'});
    const second = await signAccessToken(other._id);
    const bytes = await sampleBytes();
    const a = await sendUpload(app,token,bytes);
    const b = await sendUpload(app,second,bytes);
    assert.equal(a.status,201); assert.equal(b.status,201);
    assert.notEqual(a.body.video.filePath,b.body.video.filePath);
    assert.equal(String(a.body.video.userId),user.id);
    await request(app).get('/api/videos/'+b.body.video._id).set('Authorization','Bearer '+token).expect(404);
    await request(app).delete('/api/videos/'+a.body.video._id).set('Authorization','Bearer '+token).expect(204);
    assert.deepEqual(await readFile(b.body.video.filePath),bytes);
    await request(app).get('/api/storage').expect(401);
    const empty = await request(app).get('/api/storage').set('Authorization','Bearer '+token).expect(200);
    const occupied = await request(app).get('/api/storage').set('Authorization','Bearer '+second).expect(200);
    assert.equal(empty.body.managedBytes,0);
    assert.equal(occupied.body.managedBytes,bytes.length);
    await request(app).delete('/api/videos/'+b.body.video._id).set('Authorization','Bearer '+second).expect(204);
  });
});
