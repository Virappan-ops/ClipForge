import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import request from 'supertest';
import fs from 'node:fs';

const database = 'clipforge_assets_test_' + randomUUID().replaceAll('-', '');
process.env.NODE_ENV = 'test';
const mongoPort = Number(process.env.TEST_MONGO_PORT ?? 27017);
assert.ok(Number.isInteger(mongoPort) && mongoPort > 0 && mongoPort <= 65535);
process.env.MONGO_URI = `mongodb://127.0.0.1:${mongoPort}/${database}`;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();

const { app } = await import('../src/app.js');
const { closeEventTicketStore } = await import('../src/modules/events/events.tickets.js');
const { User } = await import('../src/models/user.js');
const { Video, Moment } = await import('../src/models/media.js');
const { Asset, Edit, Short } = await import('../src/models/shorts.js');
const { issueSession } = await import('../src/modules/auth/auth.service.js');
const { mediaRoot, removeStoredFile } = await import('../src/modules/videos/videos.storage.js');
const { shortEdl } = await import('../src/modules/shorts/edl.js');
const { attemptPath, renderMedia, verifyOutput } = await import('../src/modules/shorts/shorts.media.js');

let workDir;
let owner;
let outsider;
let ownerAuth;
let outsiderAuth;
const createdMediaFiles = new Set();

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-assets-test-'));
  await mkdir(mediaRoot, { recursive: true });
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Asset.init(), Edit.init(), Short.init()]);
  const passwordHash = await bcrypt.hash('TestPassword123!', 10);
  [owner, outsider] = await User.create([
    { name: 'AudioOwner', email: `owner-${randomUUID()}@example.test`, passwordHash, emailVerifiedAt: new Date() },
    { name: 'AudioOutsider', email: `outsider-${randomUUID()}@example.test`, passwordHash, emailVerifiedAt: new Date() },
  ]);
  const [ownerSess, outSess] = await Promise.all([issueSession(owner), issueSession(outsider)]);
  ownerAuth = { Authorization: `Bearer ${ownerSess.accessToken}` };
  outsiderAuth = { Authorization: `Bearer ${outSess.accessToken}` };
});

after(async () => {
  for (const filePath of createdMediaFiles) {
    await removeStoredFile(filePath).catch(() => {});
  }
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await closeEventTicketStore();
    await mongoose.disconnect();
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
});

function pcmToneStats(mp4Path, freqHz) {
  const pcm = execFileSync('ffmpeg', [
    '-v', 'error', '-i', mp4Path, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1',
  ]);
  const n = Math.floor(pcm.length / 4);
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const s = pcm.readFloatLE(i * 4);
    const angle = (2 * Math.PI * freqHz * i) / 16000;
    re += s * Math.cos(angle);
    im += s * Math.sin(angle);
  }
  return n > 0 ? (2 * Math.hypot(re, im)) / n : 0;
}

test('Audio Asset lifecycle: upload validation, storage accounting, ticketed streaming, bounded waveform, cross-account 404, 409 in-use guard, mixed render, and deletion cleanup', async () => {
  const wavPath = path.join(workDir, 'tone-880.wav');
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*880*t):c=stereo:s=48000:d=2',
    '-c:a', 'pcm_s16le', wavPath,
  ], { windowsHide: true });
  const badMp4Path = path.join(workDir, 'has-video.mp4');
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:r=24:d=1',
    '-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*440*t):c=stereo:s=48000:d=1',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', badMp4Path,
  ], { windowsHide: true });

  // 1. Reject disallowed extension & MP4 with real video stream
  const badExtRes = await request(app)
    .post('/api/assets/audio')
    .set(ownerAuth)
    .attach('audio', Buffer.from('not-audio'), 'notes.txt');
  assert.equal(badExtRes.status, 400);
  const playlist = await request(app).post('/api/assets/audio').set(ownerAuth)
    .attach('audio', Buffer.from('ffconcat version 1.0\nfile ignored.wav\n'), 'playlist.wav');
  assert.equal(playlist.status, 400);
  assert.equal(playlist.body.error.code, 'INVALID_AUDIO');

  const badStreamRes = await request(app)
    .post('/api/assets/audio')
    .set(ownerAuth)
    .attach('audio', badMp4Path);
  assert.equal(badStreamRes.status, 400);

  // 2. Upload valid audio asset
  const uploadRes = await request(app)
    .post('/api/assets/audio')
    .set(ownerAuth)
    .field('title', 'Synth 880')
    .field('kind', 'audio')
    .attach('audio', wavPath);
  assert.equal(uploadRes.status, 201);
  const assetId = uploadRes.body.asset._id;
  assert.equal(uploadRes.body.asset.title, 'Synth 880');
  assert.ok(Math.abs(uploadRes.body.asset.meta.duration - 2) < 0.1);

  const assetDoc = await Asset.findById(assetId).lean();
  createdMediaFiles.add(assetDoc.path);
  createdMediaFiles.add(assetDoc.audioPath);

  // 3. Storage accounting across /api/assets and /api/videos
  const expectedBytes = assetDoc.meta.size + assetDoc.meta.waveSize;
  const listRes = await request(app).get('/api/assets').set(ownerAuth);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.assets.length, 1);
  assert.equal(listRes.body.audioStorageBytes, expectedBytes);

  const videosRes = await request(app).get('/api/videos').set(ownerAuth);
  assert.equal(videosRes.status, 200);
  assert.equal(videosRes.body.storageBytes, expectedBytes);

  // 4. Cross-account isolation: outsider receives 404 across every asset route
  const outList = await request(app).get('/api/assets').set(outsiderAuth);
  assert.equal(outList.status, 200);
  assert.equal(outList.body.assets.length, 0);

  assert.equal((await request(app).get(`/api/assets/${assetId}/waveform`).set(outsiderAuth)).status, 404);
  assert.equal((await request(app).post(`/api/assets/${assetId}/stream-ticket`).set(outsiderAuth)).status, 404);
  assert.equal((await request(app).delete(`/api/assets/${assetId}`).set(outsiderAuth)).status, 404);

  // 5. Bounded waveform verification
  const waveRes = await request(app)
    .get(`/api/assets/${assetId}/waveform?start=0&end=2&buckets=200`)
    .set(ownerAuth);
  assert.equal(waveRes.status, 200);
  assert.equal(waveRes.body.available, true);
  assert.ok(Array.isArray(waveRes.body.peaks) && waveRes.body.peaks.length > 0);
  assert.ok(Math.max(...waveRes.body.peaks.map(b => Math.abs(b[1]))) > 0.1);

  // 6. Ticketed HTTP 206 streaming + renew + revoke
  const ticketRes = await request(app).post(`/api/assets/${assetId}/stream-ticket`).set(ownerAuth).send({});
  assert.equal(ticketRes.status, 200);
  const { ticket } = ticketRes.body;
  const rangeRes = await request(app)
    .get(`/api/assets/${assetId}/stream?ticket=${encodeURIComponent(ticket)}`)
    .set('Range', 'bytes=0-1023');
  assert.equal(rangeRes.status, 206);
  assert.match(rangeRes.headers['content-range'], /^bytes 0-1023\/\d+$/);

  const renewRes = await request(app)
    .post(`/api/assets/${assetId}/stream-ticket/renew`)
    .set(ownerAuth)
    .send({ ticket });
  assert.equal(renewRes.status, 200);

  const revokeRes = await request(app)
    .post(`/api/assets/${assetId}/stream-ticket/revoke`)
    .set(ownerAuth)
    .send({ ticket });
  assert.equal(revokeRes.status, 204);

  const postRevoke = await request(app)
    .get(`/api/assets/${assetId}/stream?ticket=${encodeURIComponent(ticket)}`);
  assert.equal(postRevoke.status, 404);

  // 7. Create owned Video + Short + Edit referencing audio asset -> DELETE must return 409 ASSET_IN_USE
  const videoPath = path.join(mediaRoot, `${randomUUID()}.mp4`);
  createdMediaFiles.add(videoPath);
  execFileSync('ffmpeg', [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=360x640:r=24:d=2',
    '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t):c=stereo:s=48000:d=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath,
  ], { windowsHide: true });
  const videoStat = await stat(videoPath);
  const videoDoc = await Video.create({
    userId: owner._id,
    title: 'Owner Video 440',
    sourceType: 'upload',
    filePath: videoPath,
    meta: { duration: 2, size: videoStat.size },
  });
  const momentDoc = await Moment.create({ userId: owner._id, videoId: videoDoc._id, state: 'confirmed', start: 0, end: 2 });
  const shortDoc = await Short.create({
    userId: owner._id,
    videoId: videoDoc._id,
    momentId: momentDoc._id,
    start: 0,
    end: 2,
    layout: 'gameplay_full',
    status: 'draft',
  });
  const mixedEdl = shortEdl({
    videoId: String(videoDoc._id),
    momentId: String(momentDoc._id),
    start: 0,
    end: 2,
    layout: 'gameplay_full',
  }, 2);
  mixedEdl.fps = mixedEdl.export.fps = 24;
  mixedEdl.assets.push({ id: 'aud_bgm', kind: 'audio', path: `audio:${assetId}`, duration: 2 });
  mixedEdl.tracks[1].items.push({
    id: 'bgm_clip',
    assetId: 'aud_bgm',
    start: 0,
    duration: 2,
    in: 0,
    out: 2,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    transition: { type: 'none', duration: 0 },
  });
  const { admit, release } = await import('../src/services/accountLifecycle.js');
  const saveClaim = await admit(owner._id, 'audio-catalog');
  try {
    assert.equal((await request(app).delete(`/api/assets/${assetId}`).set(ownerAuth)).status, 409);
  } finally {
    await release(owner._id, saveClaim);
  }
  await Short.updateOne({ _id: shortDoc._id, userId: owner._id }, { $set: {
    editSave: { token: randomUUID(), version: 1, edl: mixedEdl },
  } });
  const pendingDelete = await request(app).delete(`/api/assets/${assetId}`).set(ownerAuth);
  assert.equal(pendingDelete.body.error.code, 'ASSET_IN_USE');
  await Edit.create({ userId: owner._id, shortId: shortDoc._id, version: 1, edl: mixedEdl });
  await Short.updateOne({ _id: shortDoc._id, userId: owner._id }, { $unset: { editSave: 1 } });

  const inUseRes = await request(app).delete(`/api/assets/${assetId}`).set(ownerAuth);
  assert.equal(inUseRes.status, 409);
  assert.equal(inUseRes.body.error.code, 'ASSET_IN_USE');

  // Cross-account Edit save referencing owner's audio asset must fail
  const outVideo = await Video.create({
    userId: outsider._id,
    title: 'Out Video',
    sourceType: 'upload',
    filePath: videoPath,
    meta: { duration: 2, size: 1 },
  });
  const outMoment = await Moment.create({ userId: outsider._id, videoId: outVideo._id, state: 'confirmed', start: 0, end: 2 });
  const outShort = await Short.create({
    userId: outsider._id,
    videoId: outVideo._id,
    momentId: outMoment._id,
    start: 0,
    end: 2,
    layout: 'gameplay_full',
    status: 'draft',
  });
  const outEdl = shortEdl({ videoId: String(outVideo._id), momentId: String(outMoment._id), start: 0, end: 2, layout: 'gameplay_full' }, 2);
  outEdl.assets.push({ id: 'stolen', kind: 'audio', path: `audio:${assetId}`, duration: 2 });
  await Edit.create({ userId: outsider._id, shortId: outShort._id, version: 1, edl: outEdl });
  const stealRes = await request(app)
    .put(`/api/edits/${outShort._id}`)
    .set(outsiderAuth)
    .set('If-Match', '"1"')
    .send({ edl: outEdl });
  assert.equal(stealRes.status, 404);

  // 8. Real FFmpeg renderMedia combining 440Hz video + 880Hz Asset audio
  const rendersRoot = path.resolve(mediaRoot, '..', 'renders', String(owner._id), String(shortDoc._id));
  await mkdir(rendersRoot, { recursive: true });
  const outMp4 = path.join(rendersRoot, `${randomUUID()}.mp4`);
  try {
    await renderMedia(videoDoc.toObject(), mixedEdl, outMp4, undefined, { sourceRoot: mediaRoot });
    const probed = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', outMp4]));
    verifyOutput(probed, 2, [1080, 1920], 24);
    const amp440 = pcmToneStats(outMp4, 440);
    const amp880 = pcmToneStats(outMp4, 880);
    assert.ok(amp440 > 0.15, `expected 440Hz video tone in mix, got ${amp440}`);
    assert.ok(amp880 > 0.15, `expected 880Hz asset tone in mix, got ${amp880}`);

    // Measure decoded onset against a silent base, including AAC and limiter delay.
    const timed = structuredClone(mixedEdl);
    timed.tracks[0].items[0].muted = true;
    Object.assign(timed.tracks[1].items[0], { start: 0.25, duration: 1, out: 1 });
    const timedOutput = path.join(rendersRoot, randomUUID() + '.mp4');
    await renderMedia(videoDoc.toObject(), timed, timedOutput, undefined, {sourceRoot:mediaRoot});
    const raw = execFileSync('ffmpeg',['-v','error','-i',timedOutput,'-vn','-ac','1','-ar','48000','-f','f32le','pipe:1']);
    let onset = -1;
    for (let i = 0; i < raw.length / 4; i++) {
      if (Math.abs(raw.readFloatLE(i * 4)) > 0.05) { onset = i / 48000; break; }
    }
    console.log('Decoded onset seconds', onset, 'expected', 0.25, 'delta', onset - 0.25);
    assert.ok(Math.abs(onset - 0.25) < 0.010);
    for (const t of [0.1,1.5]) assert.ok(Math.abs(raw.readFloatLE(t * 48000 * 4)) < 0.001);

    // Cross-account Asset must fail during renderMedia
    const outDest = await attemptPath(outShort, randomUUID(), { create: true });
    await assert.rejects(
      renderMedia(outVideo.toObject(), outEdl, outDest, undefined, { sourceRoot: mediaRoot }),
      /owned available audio asset/,
    );
  } finally {
    await rm(path.resolve(mediaRoot, '..', 'renders', String(owner._id)), { recursive: true, force: true }).catch(() => {});
    await rm(path.resolve(mediaRoot, '..', 'renders', String(outsider._id)), { recursive: true, force: true }).catch(() => {});
  }

  // 9. Account deletion removes Asset records & unlinks both audio file & waveform .wav
  const delAccountRes = await request(app)
    .post('/api/auth/account/delete')
    .set(ownerAuth)
    .send({ confirm: true, password: 'TestPassword123!' });
  assert.ok([202, 204].includes(delAccountRes.status));
  assert.equal(await Asset.countDocuments({ userId: owner._id }), 0);
  await assert.rejects(access(assetDoc.path), { code: 'ENOENT' });
  await assert.rejects(access(assetDoc.audioPath), { code: 'ENOENT' });
});

test('audio upload keeps accepted files across lost insert and release acknowledgements; guarded recovery is repeatable', async t => {
  const { reconcileUploadIntent } = await import('../src/modules/videos/videos.uploadRecovery.js');
  const source = path.join(workDir, 'recovery.wav');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=duration=0.1',source]);
  const upload = () => request(app).post('/api/assets/audio').set(outsiderAuth).attach('audio', source);
  const save = Asset.prototype.save;
  const lost = t.mock.method(Asset.prototype, 'save', async function (...args) {
    await save.apply(this, args);
    throw new Error('Injected lost insert acknowledgement');
  });
  const accepted = await upload();
  lost.mock.restore();
  assert.equal(accepted.status, 201);
  const originalUpdate = User.updateOne;
  const failed = t.mock.method(User, 'updateOne', function (filter, update, ...options) {
    if (update.$pull?.accountOperations?.token?.startsWith('audio-')) throw new Error('Injected release failure');
    return originalUpdate.call(this, filter, update, ...options);
  });
  const interrupted = await upload();
  failed.mock.restore();
  assert.equal(interrupted.status, 500);
  const user = await User.findById(outsider._id).select('+accountOperations').lean();
  const claim = user.accountOperations.find(op => op.token.startsWith('audio-'));
  assert.ok(claim);
  const rows = await Asset.find({userId:outsider._id});
  assert.equal(rows.length, 2);
  for (const row of rows) for (const file of [row.path,row.audioPath]) {
    await access(file);
    createdMediaFiles.add(file);
  }
  const derivedPath = path.join(mediaRoot,claim.derivedFile);
  const original = await readFile(derivedPath);
  const corrupted = Buffer.from(original);
  corrupted[corrupted.length-1] ^= 1;
  await writeFile(derivedPath,corrupted);
  assert.equal((await reconcileUploadIntent(outsider._id,claim.token)).status,'needs_review');
  await writeFile(derivedPath,original);
  assert.equal((await reconcileUploadIntent(outsider._id,claim.token)).status,'accepted');
  assert.equal((await reconcileUploadIntent(outsider._id,claim.token)).status,'no_active_intent');
  const disconnected = t.mock.method(Asset.prototype, 'save', async function (...args) {
    await save.apply(this,args);
    throw new Error('Injected disconnect after insertion');
  });
  const noRead = t.mock.method(Asset,'findOne',() => { throw new Error('Injected reconciliation read outage'); });
  try { assert.equal((await upload()).status,500); }
  finally { disconnected.mock.restore(); noRead.mock.restore(); }
  const pending = (await User.findById(outsider._id).select('+accountOperations')).accountOperations
    .find(op => op.token.startsWith('audio-'));
  assert.equal((await reconcileUploadIntent(outsider._id,pending.token)).status,'accepted');
  createdMediaFiles.add(path.join(mediaRoot,pending.file));
  createdMediaFiles.add(path.join(mediaRoot,pending.derivedFile));
});

test('ENOSPC audio upload returns 507 without an Asset or abandoned upload claim', async t => {
  const testOwner = await User.create({ name: 'DiskFullFixture', email: randomUUID() + '@example.test', passwordHash: 'unused', emailVerifiedAt: new Date() });
  const session = await issueSession(testOwner);
  const before = await readdir(mediaRoot);
  const original = fs.createWriteStream;
  let injected = 0;
  t.mock.method(fs, 'createWriteStream', function(file, ...args) {
    const stream = original.call(this, file, ...args);
    injected++;
    stream.once('open', () => stream.destroy(Object.assign(new Error('disk full'), { code: 'ENOSPC' })));
    return stream;
  });
  const response = await request(app).post('/api/assets/audio').set('Authorization', 'Bearer ' + session.accessToken).attach('audio', Buffer.from('synthetic'), 'fixture.wav');
  assert.ok(injected > 0, 'Upload write fault must actually execute');
  assert.equal(response.status, 507, JSON.stringify(response.body));
  assert.equal(response.body.error.code, 'INSUFFICIENT_STORAGE');
  assert.equal(await Asset.countDocuments({ userId: testOwner.id }), 0);
  assert.equal(await User.exists({ _id: testOwner.id, accountOperations: { $elemMatch: { kind: 'upload' } } }), null);
  assert.deepEqual(await readdir(mediaRoot), before);
});

test('rollback unlink failure retains claim; partial audio needs offline review until both paths are absent', async () => {
  const { default:express } = await import('express');
  const { createAssetsRouter } = await import('../src/modules/assets/assets.routes.js');
  const { reconcileUploadIntent } = await import('../src/modules/videos/videos.uploadRecovery.js');
  const { errorHandler } = await import('../src/middleware/errorHandler.js');
  const isolated = express();
  isolated.use('/api/assets', createAssetsRouter({rollbackFile:async () => { throw new Error('Injected unlink failure'); }}));
  isolated.use(errorHandler);
  const result = await request(isolated).post('/api/assets/audio').set(outsiderAuth).attach('audio',Buffer.from('invalid'),'bad.wav');
  assert.equal(result.status,500);
  const user = await User.findById(outsider._id).select('+accountOperations').lean();
  const claim = user.accountOperations.find(op => op.token.startsWith('audio-'));
  const recover = () => reconcileUploadIntent(outsider._id, claim.token);
  assert.equal((await recover()).status,'needs_review');
  const source = path.join(mediaRoot,claim.file);
  const derivedFile = claim.audioAssetId + '-0000000000000000-audio.wav';
  await User.updateOne({_id:outsider._id,'accountOperations.token':claim.token},{$set:{'accountOperations.$.derivedFile':derivedFile}});
  const derived = path.join(mediaRoot,derivedFile);
  await writeFile(derived,'partial',{flag:'wx'});
  assert.equal((await recover()).status,'needs_review');
  await rm(source);
  assert.equal((await recover()).status,'needs_review');
  await rm(derived);
  const edl = shortEdl({videoId:new mongoose.Types.ObjectId(), momentId:new mongoose.Types.ObjectId(),
    start:0,end:2,layout:'gameplay_full'},2);
  edl.assets.push({id:'pending_audio',kind:'audio',duration:2,path:'audio:'+claim.audioAssetId});
  const ref = await Edit.create({userId:outsider._id,shortId:new mongoose.Types.ObjectId(),version:1,edl});
  assert.equal((await recover()).status,'needs_review');
  await Edit.deleteOne({userId:outsider._id,_id:ref._id});
  assert.equal((await recover()).status,'absent');
  assert.equal((await recover()).status,'no_active_intent');
});

test('decoded PCM stops at the output cap despite a caller underestimating input duration', async () => {
  const { convertAudioWave } = await import('../src/modules/assets/assets.routes.js');
  const source = path.join(workDir,'long.wav');
  const wave = path.join(workDir,'limited.wav');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=duration=3',source]);
  await assert.rejects(convertAudioWave(source,wave,0.125),{code:'INVALID_AUDIO'});
  assert.ok((await stat(wave)).size <= 1.125 * 16000 + 1024);
});

test('Re-edit exported video preserves immutable export, reports owner usage, supports hide/restore across playback/render/storage/deletion, and gates permanent delete', async t => {
  const passwordHash = await bcrypt.hash('TestPassword123!', 10);
  const [alice, bob] = await User.create([
    { name: 'AliceReedit', email: `alice-${randomUUID()}@example.test`, passwordHash, emailVerifiedAt: new Date() },
    { name: 'BobOutsider', email: `bob-${randomUUID()}@example.test`, passwordHash, emailVerifiedAt: new Date() },
  ]);
  const [aliceSess, bobSess] = await Promise.all([issueSession(alice), issueSession(bob)]);
  const aliceAuth = { Authorization: `Bearer ${aliceSess.accessToken}` };
  const bobAuth = { Authorization: `Bearer ${bobSess.accessToken}` };

  const wavUsed = path.join(workDir, 'used-880.wav');
  const wavUnused = path.join(workDir, 'unused-440.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*880*t):c=stereo:s=48000:d=2', '-c:a', 'pcm_s16le', wavUsed]);
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t):c=stereo:s=48000:d=1', '-c:a', 'pcm_s16le', wavUnused]);

  const upUsed = await request(app).post('/api/assets/audio').set(aliceAuth).field('title', 'BGM Lock Test').attach('audio', wavUsed);
  assert.equal(upUsed.status, 201);
  const usedId = upUsed.body.asset._id;
  const usedDoc = await Asset.findById(usedId).lean();
  createdMediaFiles.add(usedDoc.path);
  createdMediaFiles.add(usedDoc.audioPath);

  const upUnused = await request(app).post('/api/assets/audio').set(aliceAuth).field('title', 'Disposable Clip').attach('audio', wavUnused);
  assert.equal(upUnused.status, 201);
  const unusedId = upUnused.body.asset._id;
  const unusedDoc = await Asset.findById(unusedId).lean();
  createdMediaFiles.add(unusedDoc.path);
  createdMediaFiles.add(unusedDoc.audioPath);

  // Create Alice's Video + exported Moment-backed Short referencing usedId
  const videoPath = path.join(mediaRoot, `${randomUUID()}.mp4`);
  createdMediaFiles.add(videoPath);
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=navy:s=360x640:r=24:d=2',
    '-f', 'lavfi', '-i', 'aevalsrc=0.2*sin(2*PI*440*t):c=stereo:s=48000:d=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath,
  ]);
  const videoStat = await stat(videoPath);
  const videoDoc = await Video.create({
    userId: alice._id,
    title: 'Exported Match',
    sourceType: 'upload',
    filePath: videoPath,
    proxyPath: videoPath,
    audioPath: usedDoc.audioPath,
    status: 'ready',
    meta: { duration: 2, size: videoStat.size },
  });
  const momentDoc = await Moment.create({ userId: alice._id, videoId: videoDoc._id, state: 'confirmed', start: 0, end: 2 });
  const readyShortId = new mongoose.Types.ObjectId();
  const readyEditId = new mongoose.Types.ObjectId();
  const readyEdl = shortEdl({
    videoId: String(videoDoc._id),
    momentId: String(momentDoc._id),
    start: 0,
    end: 2,
    layout: 'gameplay_full',
  }, 2);
  readyEdl.fps = readyEdl.export.fps = 24;
  readyEdl.assets.push({ id: 'aud_lock', kind: 'audio', path: `audio:${usedId}`, duration: 2, name: 'BGM Lock Test' });
  readyEdl.tracks[1].items.push({
    id: 'bgm_lock',
    assetId: 'aud_lock',
    start: 0,
    duration: 2,
    in: 0,
    out: 2,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
    transition: { type: 'none', duration: 0 },
  });
  await Short.create({
    _id: readyShortId,
    userId: alice._id,
    videoId: videoDoc._id,
    momentId: momentDoc._id,
    editId: readyEditId,
    editRevision: 4,
    renderRevision: 4,
    delivery: 2,
    attempt: 1,
    renderPath: path.resolve(mediaRoot, '..', 'renders', String(alice._id), String(readyShortId), `${randomUUID()}.mp4`),
    status: 'ready',
    title: 'Exported Match',
    layout: 'gameplay_full',
    duration: 2,
  });
  await Edit.create({ _id: readyEditId, userId: alice._id, shortId: readyShortId, version: 4, edl: readyEdl });
  const originalFile = (await Short.findById(readyShortId)).renderPath;
  await mkdir(path.dirname(originalFile), {recursive:true});
  await renderMedia(videoDoc.toObject(),readyEdl,originalFile,undefined,{sourceRoot:mediaRoot});
  const originalBytes = await readFile(originalFile);

  // 1. Owner usage info accurately reports locked export & blocks permanent delete
  const usageRes = await request(app).get(`/api/assets/${usedId}/usage`).set(aliceAuth);
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.body.canDelete, false);
  assert.equal(usageRes.body.usage.length, 1);
  assert.equal(usageRes.body.usage[0].shortId, String(readyShortId));
  assert.equal(usageRes.body.usage[0].status, 'ready');
  assert.equal(usageRes.body.usage[0].editable, false);

  const listBeforeHide = await request(app).get('/api/assets').set(aliceAuth);
  assert.equal(listBeforeHide.status, 200);
  const usedListRow = listBeforeHide.body.assets.find((a) => a._id === usedId);
  const unusedListRow = listBeforeHide.body.assets.find((a) => a._id === unusedId);
  assert.equal(usedListRow.canDelete, false);
  assert.equal(unusedListRow.canDelete, true);

  const blockedDel = await request(app).delete(`/api/assets/${usedId}`).set(aliceAuth);
  assert.equal(blockedDel.status, 409);
  assert.equal(blockedDel.body.error.code, 'ASSET_IN_USE');
  assert.equal(blockedDel.body.error.details.projects[0].shortId, String(readyShortId));

  // Cross-account isolation on usage/hide/restore/re-edit
  assert.equal((await request(app).get(`/api/assets/${usedId}/usage`).set(bobAuth)).status, 404);
  assert.equal((await request(app).post(`/api/assets/${usedId}/hide`).set(bobAuth).send({})).status, 404);
  assert.equal((await request(app).post(`/api/assets/${usedId}/restore`).set(bobAuth).send({})).status, 404);
  assert.equal((await request(app).post(`/api/edits/${readyEditId}/re-edit`).set(bobAuth).send({})).status, 404);

  // 2. Hide referenced audio from library while preserving storage accounting, playback, waveform, usage & rendering
  const expectedAudioBytes = (usedDoc.meta.size + usedDoc.meta.waveSize) + (unusedDoc.meta.size + unusedDoc.meta.waveSize);
  const hideRes = await request(app).post(`/api/assets/${usedId}/hide`).set(aliceAuth).send({});
  assert.equal(hideRes.status, 200);
  assert.equal(hideRes.body.asset.hiddenFromLibrary, true);

  const afterHideList = await request(app).get('/api/assets').set(aliceAuth);
  assert.equal(afterHideList.status, 200);
  assert.equal(afterHideList.body.hiddenCount, 1);
  assert.equal(afterHideList.body.assets.some((a) => a._id === usedId), false);
  assert.equal(afterHideList.body.audioStorageBytes, expectedAudioBytes);
  assert.equal(afterHideList.body.totalStorageBytes, videoStat.size + expectedAudioBytes);

  const afterHideVideos = await request(app).get('/api/videos').set(aliceAuth);
  assert.equal(afterHideVideos.body.storageBytes, videoStat.size + expectedAudioBytes);

  const includeHiddenList = await request(app).get('/api/assets?includeHidden=1').set(aliceAuth);
  assert.equal(includeHiddenList.body.assets.some((a) => a._id === usedId && a.hiddenFromLibrary === true), true);

  // Hidden asset remains playable & waveform-accessible
  const hiddenTicket = await request(app).post(`/api/assets/${usedId}/stream-ticket`).set(aliceAuth).send({});
  assert.equal(hiddenTicket.status, 200);
  const hiddenStream = await request(app)
    .get(`/api/assets/${usedId}/stream?ticket=${encodeURIComponent(hiddenTicket.body.ticket)}`)
    .set('Range', 'bytes=0-127');
  assert.equal(hiddenStream.status, 206);
  assert.equal((await request(app).get(`/api/assets/${usedId}/waveform?start=0&end=2&buckets=100`).set(aliceAuth)).status, 200);

  // Permanent deletion STILL refused while hidden if referenced
  assert.equal((await request(app).delete(`/api/assets/${usedId}`).set(aliceAuth)).status, 409);

  // 3. Re-edit exported project (even while referenced audio is hidden!) preserves completed export & creates editable draft
  const updateEdit = Edit.findOneAndUpdate.bind(Edit);
  const inserted = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const lostInsert = t.mock.method(Edit,'findOneAndUpdate',(...args) => ({lean:async () => {
    await updateEdit(...args);
    inserted.resolve();
    await resume.promise;
    throw new Error('Injected interruption after Edit insertion');
  }}));
  const { reEditOwnedEdit } = await import('../src/modules/edits/edits.service.js');
  const interrupted = assert.rejects(reEditOwnedEdit(alice._id,readyEditId), /Injected interruption/);
  await inserted.promise;
  try {
    await request(app).post(`/api/edits/${readyEditId}/re-edit`).set(aliceAuth).send({}).expect(409);
    await request(app).delete(`/api/assets/${usedId}`).set(aliceAuth).expect(409);
  } finally { resume.resolve(); }
  await interrupted;
  lostInsert.mock.restore();
  const reEditRes = await request(app).post(`/api/edits/${readyEditId}/re-edit`).set(aliceAuth).send({});
  assert.equal(reEditRes.status, 201);
  assert.equal(reEditRes.body.reused, true);
  assert.equal(await Short.countDocuments({userId:alice._id,variantOf:readyShortId}),1);
  assert.equal(reEditRes.body.status, 'draft');
  assert.notEqual(reEditRes.body.editId, String(readyEditId));
  assert.notEqual(reEditRes.body.shortId, String(readyShortId));

  // Unmodified re-edit idempotently reuses draft; original export remains ready & immutable
  const reEditAgain = await request(app).post(`/api/edits/${readyEditId}/re-edit`).set(aliceAuth).send({});
  assert.equal(reEditAgain.body.editId, reEditRes.body.editId);
  assert.equal(reEditAgain.body.reused, true);
  const preservedReady = await Short.findById(readyShortId).lean();
  assert.equal(preservedReady.status, 'ready');
  assert.equal(preservedReady.delivery, 2);
  assert.equal(preservedReady.renderRevision, 4);

  // New draft reads, saves with hidden audio intact, and renders cleanly
  const clonedEditRes = await request(app).get(`/api/edits/${reEditRes.body.editId}`).set(aliceAuth);
  assert.equal(clonedEditRes.status, 200);
  assert.equal(clonedEditRes.body.shortStatus, 'draft');
  assert.equal(clonedEditRes.body.edl.assets.some((a) => a.path === `audio:${usedId}`), true);

  const editedDraft = structuredClone(clonedEditRes.body.edl);
  editedDraft.tracks[1].items[0].volume = 2;
  const saveClonedRes = await request(app)
    .put(`/api/edits/${reEditRes.body.editId}`)
    .set(aliceAuth)
    .set('If-Match', '"1"')
    .send({ edl: editedDraft });
  assert.equal(saveClonedRes.status, 200);
  assert.equal(saveClonedRes.body.version, 2);

  const rendersDir = path.resolve(mediaRoot, '..', 'renders', String(alice._id));
  const newRenderPath = await attemptPath({ userId: alice._id, _id: reEditRes.body.shortId }, randomUUID(), { create: true });
  try {
    await renderMedia(videoDoc.toObject(), saveClonedRes.body.edl, newRenderPath, undefined, { sourceRoot: mediaRoot });
    assert.ok(pcmToneStats(newRenderPath, 880) > 0.25, 'expected hidden audio in re-edited draft render');
    assert.deepEqual(await readFile(originalFile),originalBytes);
  } finally {
    await rm(rendersDir, { recursive: true, force: true }).catch(() => {});
  }

  // Re-edit fails with 409 when source short is actively rendering
  await Short.updateOne({ _id: readyShortId, userId: alice._id }, { $set: { status: 'rendering' } });
  assert.equal((await request(app).post(`/api/edits/${readyEditId}/re-edit`).set(aliceAuth).send({})).status, 409);
  await Short.updateOne({ _id: readyShortId, userId: alice._id }, { $set: { status: 'ready' } });

  // 4. Restore asset to visible library, permanently delete unreferenced asset, and confirm account deletion cleans hidden assets
  const restoreRes = await request(app).post(`/api/assets/${usedId}/restore`).set(aliceAuth).send({});
  assert.equal(restoreRes.status, 200);
  assert.equal(restoreRes.body.asset.hiddenFromLibrary, false);

  const unrelated = await Short.create({userId:alice._id,videoId:videoDoc._id,status:'approved',renderKind:'brand',attempt:4});
  await request(app).get(`/api/assets/${unusedId}/usage`).set(aliceAuth).expect(res => assert.equal(res.body.canDelete,true));
  await Short.updateOne({_id:unrelated._id,userId:alice._id},{$set:{renderKind:'manual'}});
  await request(app).delete(`/api/assets/${unusedId}`).set(aliceAuth).expect(409);
  await Short.updateOne({_id:unrelated._id,userId:alice._id},{$set:{status:'draft'}});
  await request(app).get(`/api/assets/${unusedId}/usage`).set(aliceAuth).expect(res => assert.equal(res.body.canDelete,true));
  await Short.updateOne({_id:unrelated._id,userId:alice._id},{$set:{status:'approved',renderKind:'brand'}});
  const delUnusedRes = await request(app).delete(`/api/assets/${unusedId}`).set(aliceAuth);
  assert.equal(delUnusedRes.status, 204);
  await assert.rejects(access(unusedDoc.path), { code: 'ENOENT' });
  await assert.rejects(access(unusedDoc.audioPath), { code: 'ENOENT' });
  await Short.updateOne({_id:unrelated._id,userId:alice._id},{$set:{status:'ready'}});

  // Re-hide usedId, then run account deletion and prove hidden asset docs & files are purged
  await request(app).post(`/api/assets/${usedId}/hide`).set(aliceAuth).send({}).expect(200);
  const delAlice = await request(app).post('/api/auth/account/delete').set(aliceAuth).send({ confirm: true, password: 'TestPassword123!' });
  assert.ok([202, 204].includes(delAlice.status));
  assert.equal(await Asset.countDocuments({ userId: alice._id }), 0);
  await assert.rejects(access(usedDoc.path), { code: 'ENOENT' });
  await assert.rejects(access(usedDoc.audioPath), { code: 'ENOENT' });
});
