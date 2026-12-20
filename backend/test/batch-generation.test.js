import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rm, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_batch_test_' + randomUUID().replaceAll('-', '');
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.CLIPFORGE_QUEUE_PREFIX = database;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { AnalysisRun, Moment, SignalSet, Transcript, Video } = await import('../src/models/media.js');
const { BrandKit } = await import('../src/models/brand.js');
const { GenerationBatch, Short } = await import('../src/models/shorts.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');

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

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Short.init(), GenerationBatch.init(), Moment.init()]);
  [ownerA, ownerB] = await User.create([
    { name: 'Batch User A', email: 'batch-a@test.example', passwordHash: 'unused' },
    { name: 'Batch User B', email: 'batch-b@test.example', passwordHash: 'unused' },
  ]);
  const [tokA, tokB] = await Promise.all([signAccessToken(ownerA.id), signAccessToken(ownerB.id)]);
  authA = { Authorization: `Bearer ${tokA}` };
  authB = { Authorization: `Bearer ${tokB}` };

  await mkdir(mediaRoot, { recursive: true });
  sourceFile = path.join(mediaRoot, `${randomUUID()}.mp4`);
  proxyFile = path.join(mediaRoot, `${randomUUID()}.mp4`);
  audioFile = path.join(mediaRoot, `${randomUUID()}.wav`);
  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=navy:s=320x180:d=40',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=40', '-c:v', 'libx264', '-c:a', 'aac', sourceFile,
  ]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', sourceFile, '-c', 'copy', proxyFile]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', sourceFile, '-vn', '-ar', '16000', '-ac', '1', audioFile]);

  video = await Video.create({
    userId: ownerA._id,
    title: 'Long Gameplay Session',
    game: 'gta6',
    sourceType: 'upload',
    filePath: sourceFile,
    proxyPath: proxyFile,
    audioPath: audioFile,
    status: 'ready',
    ingest: { source: { sha256: 'a'.repeat(64) }, proxyHash: 'a'.repeat(64), audioHash: 'a'.repeat(64) },
    meta: { duration: 40, fps: 30, width: 320, height: 180, vcodec: 'h264', acodec: 'aac', size: 10000 },
  });

  const canonicalProxy = path.join(mediaRoot, `${video._id}-${video.ingest.proxyHash.slice(0,16)}-proxy.mp4`);
  await rename(proxyFile, canonicalProxy);
  proxyFile = canonicalProxy;
  video.proxyPath = canonicalProxy;
  await video.save();

  brandKit = await BrandKit.create({
    userId: ownerA._id,
    name: 'Creator Kit',
    colors: ['#ff5500'],
    hasLogo: true,
    logoPng: tinyPng,
    watermark: { pos: 'top-right', opacity: 0.85, scale: 0.14 },
  });
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    await Promise.all([sourceFile, proxyFile, audioFile].filter(Boolean).map((p) => rm(p, { force: true })));
  }
});

test('Stage B1: analysis run persists generation preferences including duration platform note', async () => {
  const res = await request(app)
    .post(`/api/videos/${video._id}/analyze`)
    .set(authA)
    .send({
      mode: 'standard',
      weightsProfile: 'gaming',
      preferences: {
        targetCount: 4,
        durationPreset: '60-90',
        contentProfile: 'gaming',
        layout: 'blur_fill',
        autoCaptions: true,
        captionPresetId: 'bold-v1',
        brandKitId: String(brandKit._id),
      },
    })
    .expect(202);

  assert.equal(res.body.analysis.preferences.targetCount, 4);
  assert.equal(res.body.analysis.preferences.durationPreset, '60-90');
  assert.equal(res.body.analysis.preferences.resolvedDuration.maxDuration, 59);
  assert.equal(res.body.analysis.preferences.resolvedDuration.platformCapped, true);
  assert.match(res.body.analysis.preferences.resolvedDuration.note, /59s/);

  // Mark completed=false cleanup so next tests can seed their own completed runs
  await AnalysisRun.deleteOne({ _id: res.body.analysis.id });
});

test('Stage B3/B4: batch generation confirms moments, creates captioned branded Shorts idempotently, handles partial failures, and isolates owners', async () => {
  const run = await AnalysisRun.create({
    userId: ownerA._id,
    videoId: video._id,
    mode: 'standard',
    weightsProfile: 'gaming',
    status: 'completed',
    delivery: 1,
    stages: [
      { name: 'transcribe', status: 'completed' },
      { name: 'scenes', status: 'completed' },
      { name: 'signals', status: 'completed' },
      { name: 'score', status: 'completed' },
    ],
    params: {
      source: {
        audio: path.basename(audioFile),
        proxy: path.basename(proxyFile),
        hash: 'a'.repeat(64),
      },
    },
  });

  await Transcript.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: run._id,
    chunkIndex: 0,
    words: [
      { w: 'Whoa', s: 1, e: 1.5, c: 0.9 },
      { w: 'watch', s: 2, e: 2.5, c: 0.9 },
      { w: 'this', s: 2.6, e: 3.1, c: 0.9 },
      { w: 'stunt', s: 19, e: 19.5, c: 0.95 },
      { w: 'Again', s: 21, e: 22, c: 0.95 },
    ],
  });

  await SignalSet.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: run._id,
    version: 1,
    artifact: { version: 'signals.v1', duration: 40, audioObservedBins: 40, signals: { audio_energy: [], motion: [], transcript_hype: [] }, provisionalHype: [], candidates: [] },
  });

  const [m1, m2] = await Moment.create([
    {
      userId: ownerA._id,
      videoId: video._id,
      analysisRunId: run._id,
      candidateId: 'candidate-00000000',
      start: 0,
      end: 18,
      category: 'car_crash',
      score: 0.91,
      reasons: ['High audio spike', 'Sudden impact'],
      state: 'suggested',
      origin: 'ai',
    },
    {
      userId: ownerA._id,
      videoId: video._id,
      analysisRunId: run._id,
      candidateId: 'candidate-00000001',
      start: 20,
      end: 38,
      category: 'police_chase',
      score: 0.84,
      reasons: ['Sustained siren intensity'],
      state: 'suggested',
      origin: 'ai',
    },
  ]);

  // Cross-account owner cannot generate from ownerA run
  await request(app)
    .post(`/api/analysis/${run._id}/generate-shorts`)
    .set(authB)
    .send({
      idempotencyKey: 'cross-account-attempt-1',
      momentIds: [String(m1._id)],
    })
    .expect(404);

  // Concurrent identical batch clicks converge cleanly without duplicating Shorts
  const key = 'batch-key-concurrent-001';
  const body = {
    idempotencyKey: key,
    momentIds: [String(m1._id), String(m2._id)],
    preferences: {
      layout: 'blur_fill',
      autoCaptions: true,
      captionPresetId: 'bold-v1',
      brandKitId: String(brandKit._id),
      applyBrandTemplate: false,
      applyWatermark: true,
      autoRender: true,
    },
  };

  const [r1, r2] = await Promise.all([
    request(app).post(`/api/analysis/${run._id}/generate-shorts`).set(authA).send(body),
    request(app).post(`/api/analysis/${run._id}/generate-shorts`).set(authA).send(body),
  ]);
  assert.ok([200, 202].includes(r1.status));
  assert.ok([200, 202].includes(r2.status));
  assert.equal(r1.body.batch.id, r2.body.batch.id);

  // Replay after completion returns the same batch & same 2 Shorts (no duplicate Shorts!)
  const replay = await request(app)
    .post(`/api/analysis/${run._id}/generate-shorts`)
    .set(authA)
    .send(body)
    .expect(200);
  assert.equal(replay.body.batch.status, 'completed');
  assert.equal(replay.body.batch.summary.total, 2);

  const createdShorts = await Short.find({ userId: ownerA._id, videoId: video._id }).select('+renderWatermark').lean();
  assert.equal(createdShorts.length, 2);
  for (const s of createdShorts) {
    assert.equal(s.status, 'approved');
    assert.equal(s.delivery, 1);
    assert.equal(s.layout, 'blur_fill');
    assert.equal(s.captionStatus, 'available');
    assert.equal(String(s.brandKitId), String(brandKit._id));
    assert.ok(s.renderWatermark);
  }

  // Background tasks includes the batch task with direct /shorts filter route
  const tasksRes = await request(app).get('/api/tasks').set(authA).expect(200);
  const batchTask = tasksRes.body.tasks.find((t) => t.kind === 'shorts_batch');
  assert.ok(batchTask);
  assert.equal(batchTask.batchId, replay.body.batch.id);
  assert.match(batchTask.route, /\/shorts\?videoId=.*&batchId=/);
});

test('Stage B3: partial failure preserves successful Shorts and handles missing transcript honestly', async () => {
  const runNoSpeech = await AnalysisRun.create({
    userId: ownerA._id,
    videoId: video._id,
    mode: 'standard',
    weightsProfile: 'general',
    status: 'completed',
    delivery: 1,
    stages: [
      { name: 'transcribe', status: 'completed' },
      { name: 'scenes', status: 'completed' },
      { name: 'signals', status: 'completed' },
      { name: 'score', status: 'completed' },
    ],
    params: {
      source: { audio: path.basename(audioFile), proxy: path.basename(proxyFile), hash: 'a'.repeat(64) },
    },
  });
  await Transcript.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: runNoSpeech._id,
    chunkIndex: 0,
    words: [],
  });
  await SignalSet.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: runNoSpeech._id,
    version: 1,
    artifact: { version: 'signals.v1', duration: 40, audioObservedBins: 40, signals: { audio_energy: [], motion: [], transcript_hype: [] }, provisionalHype: [], candidates: [] },
  });

  const [mOk, mBadOverride] = await Moment.create([
    {
      userId: ownerA._id,
      videoId: video._id,
      analysisRunId: runNoSpeech._id,
      candidateId: 'candidate-00000010',
      start: 1,
      end: 17,
      category: 'stunt_drift',
      score: 0.77,
      reasons: ['Drift peak'],
      state: 'suggested',
      origin: 'ai',
    },
    {
      userId: ownerA._id,
      videoId: video._id,
      analysisRunId: runNoSpeech._id,
      candidateId: 'candidate-00000011',
      start: 21,
      end: 37,
      category: 'none',
      score: 0.65,
      reasons: ['Motion peak'],
      state: 'suggested',
      origin: 'ai',
    },
  ]);

  const partialRes = await request(app)
    .post(`/api/analysis/${runNoSpeech._id}/generate-shorts`)
    .set(authA)
    .send({
      idempotencyKey: 'partial-batch-key-1',
      momentIds: [String(mOk._id), String(mBadOverride._id)],
      preferences: { autoCaptions: true, autoRender: true },
      overrides: [{ momentId: String(mBadOverride._id), start: 30, end: 33 }], // < 15s fails bounds check
    })
    .expect(202);

  assert.equal(partialRes.body.batch.status, 'partial');
  assert.equal(partialRes.body.batch.summary.accepted, 1);
  assert.equal(partialRes.body.batch.summary.failed, 1);
  assert.match(partialRes.body.batch.captionNote, /No words/i);

  const okShort = await Short.findById(partialRes.body.batch.items[0].shortId).lean();
  assert.equal(okShort.captionStatus, 'unavailable');
  assert.equal(okShort.status, 'approved');
});


test('batch retry preserves completed items, rejects changed identity and never takes over an unresolved executor', async () => {
  const partial = await GenerationBatch.findOne({ userId: ownerA._id, idempotencyKey: 'partial-batch-key-1' }).lean();
  const body = { idempotencyKey: partial.idempotencyKey, momentIds: partial.items.map(i => String(i.momentId)), preferences: partial.preferences };
  const retried = await request(app).post(`/api/analysis/${partial.analysisRunId}/generate-shorts`).set(authA).send(body).expect(200);
  assert.equal(retried.body.batch.status, 'completed');
  assert.equal(retried.body.batch.items[0].shortId, String(partial.items[0].shortId));
  assert.equal(await Short.countDocuments({ userId: ownerA._id, momentId: { $in: body.momentIds } }), 2);
  await request(app).post(`/api/analysis/${partial.analysisRunId}/generate-shorts`).set(authA).send({ ...body, momentIds: body.momentIds.slice(0, 1) }).expect(409);
  const freshKey = await request(app).post(`/api/analysis/${partial.analysisRunId}/generate-shorts`).set(authA).send({ ...body, idempotencyKey: 'different-key-same-moments' }).expect(202);
  assert.equal(freshKey.body.batch.summary.reused, 2);
  assert.equal(await Short.countDocuments({ userId: ownerA._id, momentId: { $in: body.momentIds } }), 2);
  await GenerationBatch.collection.updateOne({ _id: partial._id, userId: ownerA._id }, { $set: { status: 'running', updatedAt: new Date(0) } });
  const blocked = await request(app).post(`/api/analysis/${partial.analysisRunId}/generate-shorts`).set(authA).send(body).expect(409);
  assert.equal(blocked.body.error.code, 'BATCH_RECOVERY_REQUIRED');
  assert.equal((await GenerationBatch.findById(partial._id)).status, 'running');
});

test('offline recovery is owner-scoped, requires executor proof and preserves completed items', async (t) => {
  const { recoverBatchOffline } = await import('../src/modules/shorts/batch.recovery.js');
  const batch = await GenerationBatch.findOne({ userId: ownerA._id, idempotencyKey: 'partial-batch-key-1' }).lean();
  const token = batch.executorToken;
  const stopped = async () => {};
  await assert.rejects(recoverBatchOffline(ownerA._id, batch._id, token, async () => { throw Error('executor uncertain'); }), /executor uncertain/);
  await assert.rejects(recoverBatchOffline(ownerB._id, batch._id, token, stopped), { code: 'NOT_FOUND' });
  const original = GenerationBatch.findOneAndUpdate.bind(GenerationBatch);
  const lost = t.mock.method(GenerationBatch, 'findOneAndUpdate', (...args) => {
    const query = original(...args);
    const lean = query.lean.bind(query);
    query.lean = async () => { await lean(); throw Object.assign(new Error('Lost recovery acknowledgement'), { name: 'MongoNetworkError' }); };
    return query;
  });
  await assert.rejects(recoverBatchOffline(ownerA._id, batch._id, token, stopped), /Lost recovery acknowledgement/);
  lost.mock.restore();
  const pending = await GenerationBatch.findById(batch._id).lean();
  assert.equal(pending.recovery.pending, true);
  assert.equal(pending.executorToken, undefined);
  const attempts = await Promise.allSettled([recoverBatchOffline(ownerA._id, batch._id, token, stopped), recoverBatchOffline(ownerA._id, batch._id, token, stopped)]);
  assert.ok(attempts.some(a => a.status === 'fulfilled'));
  await recoverBatchOffline(ownerA._id, batch._id, token, stopped);
  const staleWrite = await GenerationBatch.updateOne({ userId: ownerA._id, _id: batch._id, executorToken: token, status: 'running' }, { $set: { status: 'completed' } });
  assert.equal(staleWrite.matchedCount, 0);
  const body = { idempotencyKey: batch.idempotencyKey, momentIds: batch.items.map(i => String(i.momentId)), preferences: batch.preferences };
  const count = await Short.countDocuments({ userId: ownerA._id });
  const resumed = await request(app).post(`/api/analysis/${batch.analysisRunId}/generate-shorts`).set(authA).send(body).expect(200);
  assert.equal(resumed.body.batch.status, 'completed');
  assert.equal(await Short.countDocuments({ userId: ownerA._id }), count);
  assert.deepEqual(resumed.body.batch.items.map(i => i.shortId), batch.items.map(i => String(i.shortId)));
  assert.equal((await User.findById(ownerA._id).select('+accountOperations')).accountOperations.some(op => op.kind.startsWith('batch-recovery:')), false);
});

test('aged running generation cannot lose its draft; terminal adoption is CAS fenced', async t => {
  const { generateShortsBatch } = await import('../src/modules/shorts/batch.service.js');
  const { saveOwnedEdit } = await import('../src/modules/edits/edits.service.js');
  const { startExport } = await import('../src/modules/edits/edits.render.js');
  const { Edit } = await import('../src/models/shorts.js');
  const run = await AnalysisRun.create({ userId: ownerA._id, videoId: video._id, status: 'completed', stages: [{ name: 'score', status: 'completed' }] });
  const moment = await Moment.create({ userId: ownerA._id, videoId: video._id, analysisRunId: run._id, candidateId: 'ownership', start: 0, end: 18, state: 'confirmed' });
  const input = { idempotencyKey: 'aged-live-owner', momentIds: [String(moment._id)], preferences: { autoCaptions: false, autoRender: false } };
  let reached;
  const atBarrier = new Promise(r => { reached = r; });
  let resume;
  const barrier = new Promise(r => { resume = r; });
  const original = Short.updateOne.bind(Short);
  let paused = false;
  const mock = t.mock.method(Short, 'updateOne', async (filter, update, ...rest) => {
    const result = await original(filter, update, ...rest);
    if (!paused && update.$set?.generationExecutorToken) {
      paused = true;
      await GenerationBatch.collection.updateOne({ _id: update.$set.generationBatchId, userId: ownerA._id }, { $set: { updatedAt: new Date(0) } });
      reached(); await barrier;
    }
    return result;
  });
  const running = generateShortsBatch(ownerA._id, run._id, input);
  await atBarrier;
  try {
    const before = await Short.findOne({ userId: ownerA._id, momentId: moment._id }).lean();
    const competitor = await generateShortsBatch(ownerA._id, run._id, { ...input, idempotencyKey: 'aged-competitor' });
    assert.equal(competitor.batch.items[0].state, 'reused');
    const after = await Short.findById(before._id).lean();
    assert.equal(String(after.generationBatchId), String(before.generationBatchId));
    assert.equal(after.generationExecutorToken, before.generationExecutorToken);
  } finally { resume(); }
  await running; mock.mock.restore();
  const old = await Short.findOne({ userId: ownerA._id, momentId: moment._id }).lean();
  const oldEdit = await Edit.findById(old.editId).lean();
  const requests = await Promise.all(['adopter-a', 'adopter-b'].map(idempotencyKey => generateShortsBatch(ownerA._id, run._id, { ...input, idempotencyKey })));
  assert.equal(await Short.countDocuments({ userId: ownerA._id, momentId: moment._id }), 1);
  const current = await Short.findById(old._id).lean();
  assert.notEqual(current.generationExecutorToken, old.generationExecutorToken);
  assert.ok(requests.some(result => result.batch.items[0].state === 'accepted'));
  const stale = { generationBatchId: old.generationBatchId, generationExecutorToken: old.generationExecutorToken };
  await assert.rejects(saveOwnedEdit(ownerA._id, old.editId, oldEdit.version, oldEdit.edl, undefined, stale), { code: 'REVISION_CHANGED' });
  await assert.rejects(startExport(ownerA._id, old.editId, current.editRevision, stale), { code: 'BATCH_EXECUTOR_CHANGED' });
  assert.equal((await Short.findById(old._id)).delivery, 0);
});

test('actual BullMQ batch renders pinned captions and watermark, downloads and re-edits', { timeout: 240000 }, async () => {
  const { startRenderWorker } = await import('../src/jobs/renderWorker.js');
  const { verifyOutput } = await import('../src/modules/shorts/shorts.media.js');
  const batch = await GenerationBatch.findOne({ userId: ownerA._id, idempotencyKey: 'batch-key-concurrent-001' }).lean();
  assert.ok(batch);
  const close = await startRenderWorker();
  try {
    // Re-edit must wait until other batch items release their shared source lease.
    for (let i = 0; i < 1200; i++) {
      const active = await Short.exists({ userId: ownerA._id, status: { $in: ['approved', 'rendering'] } });
      if (!active) break;
      await new Promise(r => setTimeout(r, 100));
    }
    for (const item of batch.items) {
      let ready;
      for (let i = 0; i < 1200; i++) {
        const row = await Short.findOne({ userId: ownerA._id, _id: item.shortId }).lean();
        if (row.status === 'ready') { ready = row; break; }
        assert.ok(!row.renderError, row.renderError);
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(ready, 'Actual BullMQ worker must finish');
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', ready.renderPath], { encoding: 'utf8' }));
      verifyOutput(probe, 18, [1080, 1920], 30);
      const frame = t => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', ready.renderPath, '-frames:v', '1', '-vf', 'format=rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024 });
      const spoken = frame(1.2), silent = frame(10);
      let changedCaptionPixels = 0, watermarkPixels = 0;
      for (let y = 1100; y < 1900; y++) for (let x = 0; x < 1080; x++) {
        const n = (y * 1080 + x) * 3;
        if (Math.abs(spoken[n] - silent[n]) + Math.abs(spoken[n+1] - silent[n+1]) + Math.abs(spoken[n+2] - silent[n+2]) > 100) changedCaptionPixels++;
      }
      for (let y = 0; y < 400; y++) for (let x = 700; x < 1080; x++) {
        const n = (y * 1080 + x) * 3;
        if (silent[n] > 120 && silent[n+1] > 120) watermarkPixels++;
      }
      assert.ok(changedCaptionPixels > 100, `caption pixels: ${changedCaptionPixels}`);
      assert.ok(watermarkPixels > 100, `watermark pixels: ${watermarkPixels}`);
      const downloaded = await request(app).get(`/api/shorts/${ready._id}/file`).set(authA).expect(200);
      assert.deepEqual(downloaded.body, await readFile(ready.renderPath));
      const variant = await request(app).post(`/api/edits/${ready.editId}/re-edit`).set(authA).send({}).expect(201);
      await request(app).patch(`/api/shorts/${variant.body.shortId}/customize`).set(authA).send({ expectedRevision: 1, title: 'Worker verified variant', start: ready.sourceStart + 0.5 }).expect(200);
      console.log('BULLMQ BATCH EVIDENCE', JSON.stringify({ shortId: ready._id, delivery: ready.delivery, attempt: ready.attempt, changedCaptionPixels, watermarkPixels, downloadBytes: downloaded.body.length, streams: probe.streams.map(s => ({ codec: s.codec_name, duration: s.duration })) }));
    }
    const status = await request(app).get(`/api/batches/${batch._id}`).set(authA).expect(200);
    assert.equal(status.body.batch.summary.ready, 2);
    assert.equal(await Short.countDocuments({ userId: ownerA._id, generationBatchId: batch._id, variantOf: { $exists: false } }), 2);
    if (process.env.CORE_BROWSER_ACCEPTANCE === '1') {
      const { browserAcceptance } = await import('./core-browser.tmp.mjs');
      await browserAcceptance(app, ownerA, video, process.env.CORE_EVIDENCE);
    }
  } finally { await close(); }
});

test('Three+ Shorts automatic BullMQ rendering while worker is active, cross-run overlap detection, and retry-failed without duplicates', { timeout: 240000 }, async () => {
  const { startRenderWorker } = await import('../src/jobs/renderWorker.js');
  const { verifyOutput } = await import('../src/modules/shorts/shorts.media.js');

  const runThree = await AnalysisRun.create({
    userId: ownerA._id,
    videoId: video._id,
    mode: 'standard',
    weightsProfile: 'gaming',
    status: 'completed',
    delivery: 1,
    stages: [
      { name: 'transcribe', status: 'completed' },
      { name: 'scenes', status: 'completed' },
      { name: 'signals', status: 'completed' },
      { name: 'score', status: 'completed' },
    ],
    params: {
      source: { audio: path.basename(audioFile), proxy: path.basename(proxyFile), hash: 'a'.repeat(64) },
    },
  });
  await Transcript.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: runThree._id,
    chunkIndex: 0,
    words: [{ w: 'Triple', s: 1, e: 1.5, c: 0.9 }, { w: 'batch', s: 17, e: 17.5, c: 0.9 }, { w: 'payoff', s: 25, e: 25.5, c: 0.9 }],
  });
  await SignalSet.create({
    userId: ownerA._id,
    videoId: video._id,
    analysisRunId: runThree._id,
    version: 1,
    artifact: { version: 'signals.v1', duration: 40, audioObservedBins: 40, signals: { audio_energy: [], motion: [], transcript_hype: [] }, provisionalHype: [], candidates: [] },
  });

  const [mA, mB, mC] = await Moment.create([
    { userId: ownerA._id, videoId: video._id, analysisRunId: runThree._id, candidateId: 'c3-1', start: 0, end: 15.5, category: 'car_crash', score: 0.9, reasons: ['Peak 1'], state: 'suggested', origin: 'ai' },
    { userId: ownerA._id, videoId: video._id, analysisRunId: runThree._id, candidateId: 'c3-2', start: 16, end: 31.5, category: 'stunt_drift', score: 0.85, reasons: ['Peak 2'], state: 'suggested', origin: 'ai' },
    { userId: ownerA._id, videoId: video._id, analysisRunId: runThree._id, candidateId: 'c3-3', start: 23, end: 38.5, category: 'police_chase', score: 0.8, reasons: ['Peak 3'], state: 'suggested', origin: 'ai' },
  ]);

  // Start the BullMQ worker FIRST (real production behavior when Short 1 immediately claims VideoLease)
  const { claimVideoLease, releaseVideoLease, heartbeatVideoLease } = await import('../src/jobs/videoLease.js');
  const { openRenderQueue, renderJobId } = await import('../src/jobs/renderQueue.js');
  const heldLease = await claimVideoLease(ownerA._id, video._id, 'render');
  const heartbeat = heartbeatVideoLease(heldLease);
  const heldAt = Date.now();
  let leaseReleased = false;
  let closeWorker = await startRenderWorker();
  try {
    const genRes = await request(app)
      .post(`/api/analysis/${runThree._id}/generate-shorts`)
      .set(authA)
      .send({
        idempotencyKey: 'triple-live-worker-key-1',
        momentIds: [String(mA._id), String(mB._id), String(mC._id)],
        preferences: { layout: 'gameplay_full', autoCaptions: true, autoRender: true },
      })
      .expect(202);

    assert.equal(genRes.body.batch.summary.accepted, 3);
    assert.equal(genRes.body.batch.summary.failed, 0);
    assert.equal(genRes.body.batch.status, 'completed');

    const batchId = genRes.body.batch.id;
    const shortIds = genRes.body.batch.items.map((i) => i.shortId);
    assert.equal(shortIds.length, 3);

    const queueHandle = openRenderQueue();
    try {
      await queueHandle.ready();
      // A fourth delivery is cancelled while delayed; the three accepted outputs survive.
      const cancelMoment = await Moment.create({ userId: ownerA._id, videoId: video._id, analysisRunId: runThree._id,
        candidateId: 'cancel-waiting', start: 1, end: 17, state: 'confirmed' });
      const cancelMade = await request(app).post(`/api/analysis/${runThree._id}/generate-shorts`).set(authA)
        .send({ idempotencyKey: 'cancel-waiting-batch', momentIds: [String(cancelMoment._id)], preferences: { autoCaptions: false } }).expect(202);
      const cancelId = cancelMade.body.batch.items[0].shortId;
      let delayed = false;
      for (let i = 0; i < 150; i++) {
        const row = await Short.findOne({ userId: ownerA._id, _id: cancelId }).lean();
        if (await queueHandle.queue.getJobState(renderJobId(row)) === 'delayed') { delayed = true; break; }
        await new Promise(r => setTimeout(r, 100));
      }
      assert.ok(delayed, 'Real BullMQ must durably defer contention');
      const waiting = await Short.findOne({ userId: ownerA._id, _id: cancelId }).lean();
      assert.equal(waiting.attempt, 1); assert.equal(waiting.delivery, 1);
      await request(app).post(`/api/edits/${waiting.editId}/render/cancel`).set(authA).set('If-Match', '"1"').send({}).expect(202);
      while (Date.now() - heldAt < 8500) await new Promise(r => setTimeout(r, 100));
      let stableDeferred = false;
      for (let i = 0; i < 80; i++) {
        const rows = await Short.find({ userId: ownerA._id, _id: { $in: shortIds } }).lean();
        for (const row of rows) { assert.equal(row.attempt, 1); assert.equal(row.delivery, 1); }
        const states = await Promise.all(rows.map(row => queueHandle.queue.getJobState(renderJobId(row))));
        if (rows.every(row => row.status === 'approved') && states.every(state => state === 'delayed')) { stableDeferred = true; break; }
        await new Promise(r => setTimeout(r, 50));
      }
      assert.ok(stableDeferred, 'All waiting Shorts must remain durably deferred without spending attempts');
      // Persisted delayed deliveries survive the actual worker stopping/restarting.
      await closeWorker();
      await heartbeat.stop(); await releaseVideoLease(heldLease); leaseReleased = true;
      closeWorker = await startRenderWorker();
      for (let i = 0; i < 100; i++) {
        if ((await Short.findById(cancelId)).status === 'draft') break;
        await new Promise(r => setTimeout(r, 100));
      }
      const cancelled = await Short.findById(cancelId).lean();
      assert.equal(cancelled.status, 'draft'); assert.equal(cancelled.lastRenderOutcome, 'cancelled');
      assert.equal(cancelled.renderPath, undefined);
      console.log('CONTENTION EVIDENCE', JSON.stringify({ heldMs: Date.now() - heldAt, outputs: shortIds.length, waitingAttempt: 1, cancelledDelivery: cancelled.delivery, restarted: true }));
    } finally { await queueHandle.close(); }

    // Wait for BullMQ worker to automatically render all 3 without any manual Render clicks
    let readyCount = 0;
    for (let i = 0; i < 1200; i++) {
      const rows = await Short.find({ userId: ownerA._id, _id: { $in: shortIds } }).lean();
      readyCount = rows.filter((r) => r.status === 'ready').length;
      if (readyCount === 3) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(readyCount, 3, 'All 3 Shorts must render automatically via BullMQ');

    const renderedRows = await Short.find({ userId: ownerA._id, _id: { $in: shortIds } }).lean();
    for (const row of renderedRows) {
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', row.renderPath], { encoding: 'utf8' }));
      verifyOutput(probe, row.duration, [1080, 1920], 30);
    }

    // Verify GET /api/videos/:id/moments marks existingShort and overlappingShorts cleanly
    const momentsRes = await request(app)
      .get(`/api/videos/${video._id}/moments?runId=${runThree._id}`)
      .set(authA)
      .expect(200);
    const mAView = momentsRes.body.moments.find((m) => String(m._id) === String(mA._id));
    assert.equal(mAView.existingShort.status, 'ready');
    const mBView = momentsRes.body.moments.find((m) => String(m._id) === String(mB._id));
    assert.ok(mBView.overlappingShorts.length >= 1);

    // Partial failure simulation on 1 item + retry-failed preserves the other ready Shorts untouched
    const target = renderedRows[2];
    await Short.updateOne({ _id: target._id, userId: ownerA._id }, { $set: { status: 'approved', attempt: 4, renderError: 'Simulated worker failure' } });
    const failingBatch = await request(app).get(`/api/batches/${batchId}`).set(authA).expect(200);
    assert.equal(failingBatch.body.batch.summary.ready, 2);
    assert.equal(failingBatch.body.batch.summary.failed, 1);
    assert.equal(failingBatch.body.batch.canRetryFailed, true);

    const retried = await request(app)
      .post(`/api/analysis/${runThree._id}/batches/${batchId}/retry-failed`)
      .set(authA)
      .send({})
      .expect(200);
    assert.ok(retried.body.batch);

    let finalReady = 0;
    for (let i = 0; i < 1200; i++) {
      const rows = await Short.find({ userId: ownerA._id, _id: { $in: shortIds } }).lean();
      finalReady = rows.filter((r) => r.status === 'ready').length;
      if (finalReady === 3) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(finalReady, 3);
    const untouched = await Short.findById(renderedRows[0]._id).lean();
    assert.equal(untouched.delivery, 1, 'Previously ready Short must not be re-rendered');
    assert.equal(await Short.countDocuments({ userId: ownerA._id, momentId: { $in: [mA._id, mB._id, mC._id] } }), 3);
  } finally {
    await closeWorker();
    if (!leaseReleased) { await heartbeat.stop(); await releaseVideoLease(heldLease); }
  }
});
