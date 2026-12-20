import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = 'clipforge_tasks_test_' + randomUUID().replaceAll('-', '');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.CLIPFORGE_QUEUE_PREFIX = database;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { User } = await import('../src/models/user.js');
const { AnalysisRun, IngestOutbox, Video, VideoLease } = await import('../src/models/media.js');
const { Job } = await import('../src/models/operations.js');
const { Short } = await import('../src/models/shorts.js');
const { Post } = await import('../src/models/social.js');

let ownerA;
let ownerB;
let authA;
let authB;

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  [ownerA, ownerB] = await User.create([
    { name: 'Tasks A', email: 'tasks-a@test.example', passwordHash: 'unused' },
    { name: 'Tasks B', email: 'tasks-b@test.example', passwordHash: 'unused' },
  ]);
  const [tokenA, tokenB] = await Promise.all([signAccessToken(ownerA.id), signAccessToken(ownerB.id)]);
  authA = { Authorization: 'Bearer ' + tokenA };
  authB = { Authorization: 'Bearer ' + tokenB };
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

test('GET /api/tasks requires auth, aggregates all five workflows truthfully, and enforces strict owner isolation', async () => {
  await request(app).get('/api/tasks').expect(401);

  const video = await Video.create({
    userId: ownerA._id,
    title: 'Los Santos Heist',
    sourceType: 'upload',
    status: 'processing',
  });

  const outbox = await IngestOutbox.create({
    userId: ownerA._id,
    videoId: video._id,
    generationId: randomUUID(),
    steps: { probe: 'completed', thumbnail: 'completed', proxy: 'queued', audio: 'pending' },
  });
  await Job.create({
    userId: ownerA._id,
    queue: 'ingest',
    type: 'proxy',
    refType: 'Video',
    refId: video._id,
    videoId: video._id,
    outboxId: outbox._id,
    state: 'processing',
    progress: 64,
  });

  const run = await AnalysisRun.create({
    userId: ownerA._id,
    videoId: video._id,
    mode: 'enhanced',
    status: 'processing',
    delivery: 1,
    stages: [
      { name: 'transcribe', status: 'completed' },
      { name: 'vision', status: 'processing' },
    ],
  });

  await VideoLease.create({
    userId: ownerA._id,
    videoId: video._id,
    kind: 'render',
    token: randomUUID(),
    ownerId: 'test-render-worker',
    heartbeatAt: new Date(),
    leaseUntil: new Date(Date.now() + 60_000),
  });

  const brandShort = await Short.create({
    userId: ownerA._id,
    videoId: video._id,
    renderKind: 'brand',
    brandKitId: new mongoose.Types.ObjectId(),
    brandSnapshot: { kitName: 'JAAT-1', template: { templateId: 'neon-cyberpunk' } },
    title: 'Los Santos Heist · JAAT-1',
    duration: 14,
    status: 'rendering',
    renderPercent: 42,
    delivery: 1,
    attempt: 1,
  });

  const shortExport = await Short.create({
    userId: ownerA._id,
    videoId: video._id,
    momentId: new mongoose.Types.ObjectId(),
    editId: new mongoose.Types.ObjectId(),
    renderKind: 'short',
    title: 'Fail Short',
    duration: 18,
    layout: 'gameplay_full',
    status: 'approved',
    delivery: 1,
    attempt: 4,
    renderError: 'Simulated FFmpeg failure',
  });

  await Post.create({
    userId: ownerA._id,
    shortId: brandShort._id,
    platform: 'youtube',
    title: 'Upload Clip',
    visibility: 'private',
    status: 'uploading',
    renderIdentity: { size: 1000 },
    offset: 250,
  });

  const resA = await request(app).get('/api/tasks').set(authA).expect(200);
  assert.match(resA.headers['cache-control'], /no-store/);
  assert.equal(resA.body.activeCount, 4);
  assert.equal(resA.body.tasks.length, 5);

  const byKind = new Map(resA.body.tasks.map((t) => [t.kind, t]));
  assert.equal(byKind.get('ingest').stage, 'running');
  assert.equal(byKind.get('ingest').percent, 64);
  assert.equal(byKind.get('ingest').percentAvailable, true);
  assert.equal(byKind.get('analysis').id, `analysis:${run._id}`);
  assert.equal(byKind.get('analysis').route, `/ai-studio/${video._id}`);
  assert.equal(byKind.get('brand_render').stage, 'running');
  assert.equal(byKind.get('brand_render').percent, 42);
  assert.equal(byKind.get('brand_render').route, `/brand-studio?renderId=${brandShort._id}`);
  assert.equal(byKind.get('short_export').stage, 'failed');
  assert.equal(byKind.get('short_export').error, 'Simulated FFmpeg failure');
  assert.equal(byKind.get('short_export').route, `/editor/${shortExport.editId}`);
  assert.equal(byKind.get('social_publish').stage, 'running');
  assert.equal(byKind.get('social_publish').percent, 25);

  // Strict owner isolation: ownerB sees zero ownerA tasks
  const resB = await request(app).get('/api/tasks').set(authB).expect(200);
  assert.equal(resB.body.activeCount, 0);
  assert.deepEqual(resB.body.tasks, []);

  // Without an active lease or worker, a rendering Short reports worker interrupted truthfully
  await VideoLease.deleteMany({ userId: ownerA._id, videoId: video._id });
  const resAfterCrash = await request(app).get('/api/tasks').set(authA).expect(200);
  const interrupted = resAfterCrash.body.tasks.find((t) => t.kind === 'brand_render');
  assert.equal(interrupted.stage, 'waiting_worker');
  assert.equal(interrupted.stageLabel, 'Worker interrupted');
  assert.equal(interrupted.percent, 42);
});
