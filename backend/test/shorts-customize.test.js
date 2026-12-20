import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_customize_test_' + randomUUID().replaceAll('-', '');
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.CLIPFORGE_QUEUE_PREFIX = database;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { AnalysisRun, Moment, Transcript, Video } = await import('../src/models/media.js');
const { BrandKit } = await import('../src/models/brand.js');
const { Edit, Short } = await import('../src/models/shorts.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { attemptPath, renderMedia } = await import('../src/modules/shorts/shorts.media.js');
const { verifyEditCaptions } = await import('../src/modules/edits/editCaptions.js');

const tinyPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0XQAAAAASUVORK5CYII=',
  'base64',
);

let ownerA;
let ownerB;
let authA;
let authB;
let video;
let sourceFile;
let proxyFile;
let audioFile;
let brandKit;
const cleanupFiles = [];

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Short.init(), Moment.init()]);
  [ownerA, ownerB] = await User.create([
    { name: 'Custom A', email: 'custom-a@test.example', passwordHash: 'unused' },
    { name: 'Custom B', email: 'custom-b@test.example', passwordHash: 'unused' },
  ]);
  const [tokA, tokB] = await Promise.all([signAccessToken(ownerA.id), signAccessToken(ownerB.id)]);
  authA = { Authorization: `Bearer ${tokA}` };
  authB = { Authorization: `Bearer ${tokB}` };

  await mkdir(mediaRoot, { recursive: true });
  sourceFile = path.join(mediaRoot, `${randomUUID()}.mp4`);
  proxyFile = path.join(mediaRoot, `${randomUUID()}.mp4`);
  audioFile = path.join(mediaRoot, `${randomUUID()}.wav`);
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=navy:s=320x180:d=22',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=22', '-c:v', 'libx264', '-c:a', 'aac', sourceFile,
  ]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', sourceFile, '-c', 'copy', proxyFile]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', sourceFile, '-vn', '-ar', '16000', '-ac', '1', audioFile]);
  cleanupFiles.push(sourceFile, proxyFile, audioFile);

  video = await Video.create({
    userId: ownerA._id,
    title: 'Customize Source',
    game: 'gta6',
    sourceType: 'upload',
    filePath: sourceFile,
    proxyPath: proxyFile,
    audioPath: audioFile,
    status: 'ready',
    ingest: { source: { sha256: 'b'.repeat(64) }, proxyHash: 'b'.repeat(64), audioHash: 'b'.repeat(64) },
    meta: { duration: 22, fps: 30, width: 320, height: 180, vcodec: 'h264', acodec: 'aac', size: 8000 },
  });

  brandKit = await BrandKit.create({
    userId: ownerA._id,
    name: 'Settings Brand Kit',
    colors: ['#00ff88'],
    hasLogo: true,
    logoPng: tinyPng,
    watermark: { pos: 'bottom-left', opacity: 0.75, scale: 0.12 },
  });
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    await Promise.all(cleanupFiles.map((p) => rm(p, { force: true })));
  }
});

test('Stage C: customizeShort edits clip timing, framing, captions, SRT export, renders verified MP4, and enforces ready immutability', async () => {
  const run = await AnalysisRun.create({
    userId: ownerA._id,
    videoId: video._id,
    mode: 'standard',
    status: 'completed',
    delivery: 1,
    stages: [{ name: 'transcribe', status: 'completed' }, { name: 'score', status: 'completed' }],
  });
  await Transcript.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: run._id,
    chunkIndex: 0,
    words: [
      { w: 'Clean', s: 1.0, e: 1.4, c: 0.95 },
      { w: 'getaway', s: 1.5, e: 2.0, c: 0.92 },
    ],
  });
  const moment = await Moment.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: run._id,
    candidateId: 'candidate-c1',
    start: 0,
    end: 18,
    category: 'police_escape',
    score: 0.88,
    reasons: ['Chase getaway'],
    state: 'confirmed',
  });

  const createRes = await request(app)
    .post(`/api/moments/${moment._id}/shorts`)
    .set(authA)
    .send({ layout: 'gameplay_full' })
    .expect(201);
  const shortId = createRes.body.short.id;

  // Cross-account access rejected
  await request(app).get(`/api/shorts/${shortId}/captions`).set(authB).expect(404);
  await request(app).patch(`/api/shorts/${shortId}/customize`).set(authB).send({ title: 'Hack' }).expect(404);

  const capRes = await request(app).get(`/api/shorts/${shortId}/captions`).set(authA).expect(200);
  assert.equal(capRes.body.available, true);
  assert.equal(capRes.body.words.length, 2);

  const customRes = await request(app)
    .patch(`/api/shorts/${shortId}/customize`)
    .set(authA)
    .send({
      expectedRevision: 1,
      title: 'Clean Getaway Cut',
      description: 'Edited in Shorts drawer',
      hashtags: ['#gta6', 'shorts'],
      start: 0.5,
      end: 16.5,
      layout: 'blur_fill',
      framing: { x: 20, y: -10, scale: 1.15 },
      captions: {
        enabled: true,
        presetId: 'bold-v1',
        offset: 0,
        wordOverrides: [{ key: '0:0', w: 'Epic', s: 1.0, e: 1.4, c: 1 }],
      },
      brandKitId: String(brandKit._id),
      applyWatermark: true,
      applyBrandTemplate: false,
    })
    .expect(200);

  assert.equal(customRes.body.short.title, 'Clean Getaway Cut');
  assert.deepEqual(customRes.body.short.hashtags, ['gta6', 'shorts']);
  assert.equal(customRes.body.short.layout, 'blur_fill');
  assert.equal(customRes.body.short.duration, 16);
  assert.equal(customRes.body.edl.captions.presetId, 'bold-v1');
  assert.equal(customRes.body.edl.tracks[0].items[0].transform.scale, 1.15);

  const srtRes = await request(app).get(`/api/shorts/${shortId}/captions.srt`).set(authA).expect(200);
  assert.match(srtRes.text, /1\n00:00:00,500 --> 00:00:01,500\nEpic getaway/);

  // Render actual MP4 from the customized EDL + verify with ffprobe
  const shortRow = await Short.findById(shortId).lean();
  const editRow = await Edit.findById(shortRow.editId).lean();
  const words = await verifyEditCaptions(ownerA._id, video._id, editRow.edl);
  const outToken = randomUUID();
  const outFile = await attemptPath(shortRow, outToken, { create: true });
  cleanupFiles.push(outFile);
  await renderMedia(video, editRow.edl, outFile, undefined, {
    captionWords: words,
    watermark: { kitId: brandKit._id, png: tinyPng, pos: 'bottom-left', opacity: 0.75, scale: 0.12 },
  });
  const probed = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', outFile,
  ], { encoding: 'utf8' }));
  const vStream = probed.streams.find((s) => s.codec_type === 'video');
  assert.equal(vStream.width, 1080);
  assert.equal(vStream.height, 1920);
  assert.ok(Math.abs(Number(probed.format.duration) - 16) <= 0.15);

  // Mark ready and verify immutable export protection
  await Short.updateOne({ _id: shortId }, { $set: { status: 'ready', attemptToken: outToken, renderPath: outFile } });
  await request(app)
    .patch(`/api/shorts/${shortId}/customize`)
    .set(authA)
    .send({ layout: 'gameplay_full' })
    .expect(409);

  // Metadata-only update succeeds without touching the MP4
  const metaRes = await request(app)
    .patch(`/api/shorts/${shortId}/customize`)
    .set(authA)
    .send({ title: 'Updated Ready Title', expectedUpdatedAt: (await Short.findById(shortId)).updatedAt.toISOString() })
    .expect(200);
  assert.equal(metaRes.body.short.title, 'Updated Ready Title');

  // Re-edit creates a new draft variant preserving the original ready Short
  const reEditRes = await request(app)
    .post(`/api/edits/${shortRow.editId}/re-edit`)
    .set(authA)
    .send({})
    .expect(201);
  assert.notEqual(reEditRes.body.shortId, shortId);

  // Batch action skips locked ready Short and succeeds on the new draft variant
  const batchRes = await request(app)
    .post('/api/shorts/batch-action')
    .set(authA)
    .send({
      shortIds: [shortId, reEditRes.body.shortId],
      action: 'apply_brand_kit',
      brandKitId: null,
    })
    .expect(200);
  assert.equal(batchRes.body.results[0].ok, false);
  assert.equal(batchRes.body.results[1].ok, true);
});


test('customization revisions reject stale and concurrent edits without overwriting metadata', async () => {
  const short = await Short.findOne({ userId: ownerA._id, status: 'draft', variantOf: { $exists: true } }).lean();
  const edit = await Edit.findOne({ userId: ownerA._id, _id: short.editId }).lean();
  const results = await Promise.all(['Tab A', 'Tab B'].map(title => request(app)
    .patch(`/api/shorts/${short._id}/customize`).set(authA).send({ expectedRevision: edit.version, title })));
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results.find(r => r.status === 200);
  const saved = await Short.findOne({ userId: ownerA._id, _id: short._id }).lean();
  assert.equal(saved.title, winner.body.short.title);
  assert.equal(saved.metadataProvenance.title.source, 'user');
  assert.equal(saved.editRevision, edit.version + 1);
  await request(app).patch(`/api/shorts/${short._id}/customize`).set(authA)
    .send({ expectedRevision: edit.version, title: 'Stale overwrite' }).expect(409);
  assert.equal((await Short.findById(short._id)).title, saved.title);
  assert.equal((await Short.findById(short.variantOf)).title, 'Updated Ready Title');
});

test('pinned caption digest changes reject SRT and customization without remapping saved overrides', async () => {
  const short = await Short.findOne({ userId: ownerA._id, status: 'draft', variantOf: { $exists: true } }).lean();
  assert.ok(short);
  const before = await Edit.findOne({ _id: short.editId, userId: ownerA._id }).lean();
  await Transcript.updateOne({ userId: ownerA._id, analysisRunId: before.edl.captions.source }, { $set: { 'words.0.w': 'Changed' } });
  const srt = await request(app).get(`/api/shorts/${short._id}/captions.srt`).set(authA).expect(422);
  assert.equal(srt.body.error.code, 'CAPTION_TRANSCRIPT_CHANGED');
  await request(app).patch(`/api/shorts/${short._id}/customize`).set(authA).send({ expectedRevision: before.version, captions: { enabled: true, presetId: 'bold-v1' } }).expect(422);
  const after = await Edit.findOne({ _id: short.editId, userId: ownerA._id }).lean();
  assert.deepEqual(after.edl, before.edl);
  assert.equal(after.version, before.version);
});
