import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const databaseName = `clipforge_t11a_test_${randomUUID().replaceAll('-', '')}`;
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${databaseName}`;
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { AnalysisRun, Moment, Scene, SignalSet, Transcript, Video, VideoLease, VideoDeletionJournal } =
  await import('../src/models/media.js');
const { Job } = await import('../src/models/operations.js');
const { GenerationBatch } = await import('../src/models/shorts.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { createEngineClient, EngineError } = await import('../src/jobs/aiEngineClient.js');
const { processAnalysisJob, reconcileOrphanedAnalysisDeliveries } = await import('../src/jobs/analysisWorker.js');
const { beginDeletion } = await import('../src/services/accountLifecycle.js');
const { analysisJobId, dispatchAnalysisOutbox, openAnalysisQueue } = await import('../src/jobs/analysisOutbox.js');
const { saveArtifact } = await import('../src/modules/analysis/analysis.service.js');

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
});
after(async () => {
  try {
    if (mongoose.connection.readyState === 1 && mongoose.connection.name === databaseName) {
      await mongoose.connection.dropDatabase();
    }
  } finally { await mongoose.disconnect(); }
});

async function fixture({ media = true } = {}) {
  const [owner, other] = await User.create(['a', 'b'].map((name) => ({
    email: `${name}-${randomUUID()}@example.test`, passwordHash: 'mock', name,
  })));
  const userId = owner._id;
  const video = await Video.create({ userId, title: 'Synthetic test', sourceType: 'upload',
    ...(media ? { proxyPath: path.join(mediaRoot, 'fixture.mp4'), audioPath: path.join(mediaRoot, 'fixture.wav') } : {}) });
  const auth = async (user) => ({ Authorization: `Bearer ${await signAccessToken(user._id)}` });
  return { key: { userId, videoId: video._id }, url: `/api/videos/${video.id}`, owner: await auth(owner),
    stranger: await auth(other), otherId: other._id };
}

function mockedEngine() {
  const submitted = [], payloads = new Map();
  const word = { w: 'test', s: 1, e: 2, c: .9 };
  const signals = { version: 'signals.v1', duration: 30, audioObservedBins: 30,
    signals: { audio_energy: Array(30).fill(.5), motion: Array(30).fill(.5), transcript_hype: Array(30).fill(.5) },
    provisionalHype: Array(30).fill(.5), candidates: [{ start: 0, end: 8, score: .5 }] };
  return {
    submitted,
    async submit(payload) {
      const id = randomUUID();
      submitted.push(payload);
      payloads.set(id, payload);
      return id;
    },
    async poll(id, stage) {
      const payload = payloads.get(id);
      assert.equal(payload.type, stage);
      if (stage === 'transcribe') return { words: [word] };
      if (stage === 'scenes') return { scenes: [{ index: 0, start: 0, end: 30 }] };
      if (stage === 'signals') {
        assert.deepEqual(payload.params, { words: [word] });
        assert.ok(payload.paths.every((value) => value.startsWith('uploads/')));
        return signals;
      }
      assert.equal(stage, 'score');
      assert.equal(payload.params.rerank, false);
      assert.deepEqual(payload.params.analysis, signals);
      assert.deepEqual(payload.params.words, [word]);
      assert.deepEqual(payload.params.scenes, [{ index: 0, start: 0, end: 30 }]);
      return { version: 'scoring.v1', promptVersion: 'moment-rerank.v1', videoId: payload.videoId,
        rerankEnabled: false, skipped: [], moments: [{ candidateId: 'candidate-00000000', eventId: 'none',
          start: 0, end: 20, state: 'suggested', origin: 'ai', designation: 'AI SUGGESTED',
          visionConfidence: null, finalScore: .5, components: { audio: .5, motion: .5 },
          subScores: { hook: null, flow: null, payoff: null, fit: null }, rerankStatus: 'unavailable',
          reasons: ['Reranking disabled'] }] };
    },
  };
}

async function enqueue({ key, url, owner }, input = {}) {
  const response = await request(app).post(`${url}/analyze`).set(owner).send(input);
  assert.equal(response.status, 202, JSON.stringify(response.body));
  const run = await AnalysisRun.findOne({ ...key, _id: response.body.analysis.id }).lean();
  return { data: { runId: String(run._id), userId: String(key.userId), videoId: String(key.videoId),
    delivery: run.delivery }, attemptsMade: 0 };
}

test('full and stage-only analysis persist owner-scoped artifacts and expose Moment edits', async () => {
  const account = await fixture();
  const { key, url, owner, stranger } = account;
  assert.equal((await request(app).post(`${url}/analyze`).set(stranger).send({})).status, 404);
  const job = await enqueue(account);
  const engine = mockedEngine();
  await processAnalysisJob(job, { engine });
  assert.deepEqual(engine.submitted.map(({ type }) => type), ['transcribe', 'scenes', 'signals', 'score']);
  const run = await request(app).get(`${url}/analysis`).set(owner);
  assert.equal(run.body.analysis.status, 'completed');
  assert.deepEqual(run.body.analysis.stages.filter(({ status }) => status === 'unavailable')
    .map(({ name, error }) => [name, Boolean(error)]), [['vision', true], ['rerank', true]]);
  for (const resource of ['analysis', 'transcript', 'scenes', 'signals', 'moments']) {
    assert.equal((await request(app).get(`${url}/${resource}`).set(stranger)).status, 404);
  }
  assert.equal((await request(app).get(`${url}/transcript`).set(owner)).body.words.length, 1);
  assert.equal((await request(app).get(`${url}/scenes`).set(owner)).body.scenes.length, 1);
  const signals = (await request(app).get(`${url}/signals`).set(owner)).body.analysis;
  assert.equal(signals.provisionalHype.length, 30);
  const [moment] = (await request(app).get(`${url}/moments`).set(owner)).body.moments;
  assert.equal(moment.designation, 'AI SUGGESTED');
  assert.equal(moment.rerankStatus, 'unavailable');
  assert.equal(Object.hasOwn(moment.signals, 'vision'), false);
  const momentUrl = `/api/moments/${moment._id}`;
  assert.equal((await request(app).patch(momentUrl).set(stranger).send({ state: 'confirmed' })).status, 404);
  assert.equal((await request(app).patch(momentUrl).set(owner).send({ start: 1.5 })).status, 400);
  assert.equal((await request(app).patch(momentUrl).set(owner).send({ state: 'confirmed', end: 22 })).body.moment.end, 22);
  const repeated = await processAnalysisJob(job, { engine });
  assert.equal(repeated.skipped, 'Analysis inactive');
  assert.equal(await Moment.countDocuments(key), 1);
  assert.equal((await Moment.findOne({ ...key, _id: moment._id })).state, 'confirmed');
  const scoreOnly = await enqueue(account, { stages: ['score'] });
  await processAnalysisJob(scoreOnly, { engine });
  assert.equal((await Moment.findOne({ ...key, _id: moment._id })).end, 22);
  assert.equal((await request(app).patch(momentUrl).set(owner).send({ state: 'rejected' })).body.moment.state, 'rejected');
  assert.equal(await VideoLease.countDocuments(key), 0);
});

test('engine 404 is terminal needs-review and retains completed stages', async () => {
  const account = await fixture();
  const job = await enqueue(account);
  const engine = mockedEngine();
  const original = engine.poll;
  engine.poll = async (id, stage) => {
    if (stage === 'scenes') throw new EngineError('AI engine job is missing or expired', 'missing');
    return original(id, stage);
  };
  await assert.rejects(processAnalysisJob(job, { engine }), /missing or expired/);
  const run = await AnalysisRun.findOne(account.key).lean();
  assert.equal(run.status, 'needs_review');
  assert.equal(run.stages[0].status, 'completed');
  assert.equal(run.stages[1].status, 'needs_review');
  assert.equal(await Transcript.countDocuments(account.key), 1);
  await assert.rejects(deleteVideoForUser(account.key.userId, account.key.videoId), { code: 'DELETE_IN_PROGRESS' });
  assert.equal(await VideoDeletionJournal.exists(account.key), null);
  const retry = await request(app).post(`${account.url}/analyze`).set(account.owner).send({ retryRunId: run.id ?? run._id });
  assert.equal(retry.status, 409);
  assert.equal(await VideoLease.countDocuments(account.key), 0);
});

test('confirmed failure permits retry, resumes checkpoints and never duplicates results', async () => {
  const account = await fixture();
  const job = await enqueue(account);
  const engine = mockedEngine();
  const original = engine.poll;
  engine.poll = async (id, stage) => {
    if (stage === 'score') throw new EngineError('AI engine stage failed', 'failed');
    return original(id, stage);
  };
  for (let attemptsMade = 0; attemptsMade < 3; attemptsMade++) {
    await assert.rejects(processAnalysisJob({ ...job, attemptsMade }, { engine }), /stage failed/);
  }
  assert.equal((await AnalysisRun.findOne(account.key)).status, 'failed');
  engine.poll = original;
  const retry = await enqueue(account, { retryRunId: job.data.runId });
  assert.equal(retry.data.delivery, 2);
  await processAnalysisJob(retry, { engine });
  assert.deepEqual(engine.submitted.map(({ type }) => type), [
    'transcribe', 'scenes', 'signals', 'score', 'score', 'score', 'score',
  ]);
  for (const model of [Transcript, Scene, SignalSet, Moment]) assert.equal(await model.countDocuments(account.key), 1);
});

test('transcripts are chunked and oversized JSON fails before any artifact write', async () => {
  const account = await fixture();
  await enqueue(account, { stages: ['transcribe'] });
  const run = await AnalysisRun.findOne(account.key).lean();
  const words = Array.from({ length: 2001 }, (_, i) => ({ w: 'test', s: i, e: i + 0.2, c: 1 }));
  await saveArtifact(run, 'transcribe', { words }, {}, async () => {}, 'synthetic-job');
  const chunks = await Transcript.find(account.key).sort('chunkIndex').lean();
  assert.deepEqual(chunks.map(({ words }) => words.length), [2000, 1]);
  await assert.rejects(saveArtifact(run, 'signals', { excess: 'a'.repeat(15 * 1024 * 1024) },
    {}, async () => assert.fail('artifact validated after entering write path'), 'synthetic-job'), /BSON size/);
  assert.equal(await SignalSet.countDocuments(account.key), 0);
});

test('engine client distinguishes HTTP 404 and polling deadline', async () => {
  const id = randomUUID(), signal = new AbortController().signal;
  const absent = createEngineClient({ fetchImpl: async () => new Response('', { status: 404 }) });
  await assert.rejects(absent.poll(id, 'score', signal), { disposition: 'missing' });
  const running = createEngineClient({ fetchImpl: async () => Response.json({ state: 'running' }),
    interval: 5, budgets: { score: 25 } });
  await assert.rejects(running.poll(id, 'score', signal), { disposition: 'timeout' });
});

test('analyze uses the same atomic lease as delete and rejects retained journals', async () => {
  const account = await fixture();
  const job = await enqueue(account);
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const engine = mockedEngine();
  const original = engine.poll;
  engine.poll = async (id, stage) => { entered.resolve(); await resume.promise; return original(id, stage); };
  const work = processAnalysisJob(job, { engine });
  try {
    await Promise.race([entered.promise, work.then(() => assert.fail('Worker exited before polling'))]);
    await assert.rejects(deleteVideoForUser(account.key.userId, account.key.videoId), { code: 'DELETE_IN_PROGRESS' });
  } finally { resume.resolve(); await work; }

  const deletion = await fixture({ media: false });
  const key = deletion.key;
  const { claimVideoLease, releaseVideoLease } = await import('../src/jobs/videoLease.js');
  const lease = await claimVideoLease(key.userId, key.videoId, 'delete');
  try {
    assert.equal((await request(app).post(`${deletion.url}/analyze`).set(deletion.owner).send({}))
      .body.error.code, 'DELETE_IN_PROGRESS');
  } finally { await releaseVideoLease(lease); }
  await VideoDeletionJournal.create({ ...key, videoSnapshot: { ...key }, filePaths: [] });
  assert.equal((await request(app).post(`${deletion.url}/analyze`).set(deletion.owner).send({}))
    .body.error.code, 'DELETE_IN_PROGRESS');
  assert.equal(await VideoLease.countDocuments(key), 0);
});

test('partial analysis cleanup retains journal and safely resumes with owner-scoped absence verification',
  async (t) => {
    const { key, otherId } = await fixture({ media: false });
    const other = { ...key, userId: otherId };
    const run = await AnalysisRun.create({ ...key, status: 'queued', delivery: 1 });
    const otherRun = await AnalysisRun.create(other);
    const scope = { ...key, analysisRunId: run._id };
    const foreign = { ...other, analysisRunId: otherRun._id };
    await GenerationBatch.create([{ ...scope, idempotencyKey: 'cleanup' }, { ...foreign, idempotencyKey: 'cleanup' }]);
    const models = [Transcript, Scene, SignalSet, Moment];
    for (const model of models) await model.create([scope, foreign]);
    await Job.create([{ ...key, queue: 'analyze' }, { ...other, queue: 'analyze' }, { ...key, queue: 'ingest' }]);
    const { queue, close } = openAnalysisQueue();
    try {
      await queue.waitUntilReady();
      await dispatchAnalysisOutbox(queue);
      const jid = analysisJobId(run.id, 1);
      assert.ok(await queue.getJob(jid));
      const deleteMany = SignalSet.deleteMany;
      const fail = t.mock.method(SignalSet, 'deleteMany', (filter) => {
        if (String(filter.videoId) === String(key.videoId)) throw new Error('Injected analysis cleanup failure');
        return deleteMany.call(SignalSet, filter);
      });
      await assert.rejects(deleteVideoForUser(key.userId, key.videoId), /Injected analysis cleanup failure/);
      assert.equal(await Video.exists({ _id: key.videoId, userId: key.userId }), null);
      assert.equal((await VideoDeletionJournal.findOne(key)).stage, 'files_deleted');
      assert.equal(await Transcript.exists(key), null);
      assert.ok(await SignalSet.exists(key));
      assert.equal(await queue.getJob(jid), undefined);
      fail.mock.restore();
      await deleteVideoForUser(key.userId, key.videoId);
      for (const model of [...models, AnalysisRun, GenerationBatch]) {
        assert.equal(await model.exists(key), null);
        assert.ok(await model.exists(other));
      }
      assert.equal(await Job.exists({ ...key, queue: 'analyze' }), null);
      assert.ok(await Job.exists({ ...key, queue: 'ingest' }));
      assert.ok(await Job.exists({ ...other, queue: 'analyze' }));
      assert.equal(await VideoDeletionJournal.exists(key), null);
      assert.equal(await VideoLease.exists(key), null);
    } finally { await close(); }
  });

test('orphaned analysis delivery reconciliation removes confirmed deleted-account jobs without touching deleting, active, or errored jobs',
  async (t) => {
    const active = await fixture({ media: false });
    const deleting = await fixture({ media: false });
    const activeRun = await AnalysisRun.create({ ...active.key, status: 'queued', delivery: 1 });
    const deletingRun = await AnalysisRun.create({ ...deleting.key, status: 'queued', delivery: 1 });

    const { queue, close } = openAnalysisQueue();
    const createdJobIds = [];
    try {
      await queue.waitUntilReady();
      await dispatchAnalysisOutbox(queue);
      const activeJid = analysisJobId(activeRun.id, 1);
      const deletingJid = analysisJobId(deletingRun.id, 1);
      createdJobIds.push(activeJid, deletingJid);
      assert.ok(await queue.getJob(activeJid));
      assert.ok(await queue.getJob(deletingJid));

      // Mark deleting account as deleting; its queued job must stay untouched for accountDeletion verification
      assert.equal(await beginDeletion(String(deleting.key.userId)), true);
      await assert.rejects(
        processAnalysisJob({ data: { runId: deletingRun.id, userId: String(deleting.key.userId), videoId: String(deleting.key.videoId), delivery: 1 } }),
        { code: 'ACCOUNT_UNAVAILABLE' },
      );

      // Enqueue an orphaned delivery whose User and AnalysisRun no longer exist
      const deletedUserId = new mongoose.Types.ObjectId();
      const deletedVideoId = new mongoose.Types.ObjectId();
      const deletedRunId = new mongoose.Types.ObjectId();
      const orphanJid = analysisJobId(deletedRunId, 1);
      createdJobIds.push(orphanJid);
      await queue.add('analysis', {
        runId: String(deletedRunId),
        userId: String(deletedUserId),
        videoId: String(deletedVideoId),
        delivery: 1,
      }, { jobId: orphanJid });

      // Confirmed-deleted account delivery fails immediately as UnrecoverableError (no retry churn)
      const { UnrecoverableError } = await import('bullmq');
      await assert.rejects(
        processAnalysisJob({ data: { runId: String(deletedRunId), userId: String(deletedUserId), videoId: String(deletedVideoId), delivery: 1 } }),
        error => error instanceof UnrecoverableError && /Account no longer exists/.test(error.message),
      );

      // DB lookup error preserves the orphaned job rather than deleting on uncertain reads
      const origFindOne = User.findOne.bind(User);
      const dbErrMock = t.mock.method(User, 'findOne', (filter, ...rest) => {
        if (filter && String(filter._id) === String(deletedUserId)) {
          throw new Error('Simulated DB read failure');
        }
        return origFindOne(filter, ...rest);
      });
      try {
        await reconcileOrphanedAnalysisDeliveries(queue);
      } finally {
        dbErrMock.mock.restore();
      }
      assert.ok(await queue.getJob(orphanJid), 'Orphaned job must be preserved on DB lookup errors');

      // Normal reconciliation removes ONLY the confirmed-deleted account job and preserves active + deleting jobs
      const first = await reconcileOrphanedAnalysisDeliveries(queue);
      assert.ok(first.removed >= 1);
      assert.equal(await queue.getJob(orphanJid), undefined);
      assert.ok(await queue.getJob(activeJid));
      assert.ok(await queue.getJob(deletingJid));

      // Repeated reconciliation is harmless and idempotent
      const second = await reconcileOrphanedAnalysisDeliveries(queue);
      assert.equal(second.removed, 0);
      assert.ok(await queue.getJob(activeJid));
      assert.ok(await queue.getJob(deletingJid));
    } finally {
      for (const id of createdJobIds) {
        const j = await queue.getJob(id).catch(() => null);
        await j?.remove().catch(() => {});
      }
      await close();
    }
  });

test('capabilities endpoint reports authenticated live vision/rerank status truthfully', async () => {
  const { owner } = await fixture({ media: false });
  assert.equal((await request(app).get('/api/analysis/capabilities')).status, 401);

  const originalEngine = app.get('engineClient');
  try {
    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'available',
              availableModels: ['qwen2.5vl:3b', 'qwen2.5:7b-instruct'],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
          },
          gpuLock: 'idle',
          ollamaReachable: true,
          gpuMemoryMiB: { total: 6144, free: 5800 },
        };
      },
    });
    const ok = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.enhancedAvailable, true);
    assert.equal(ok.body.gpu.status, 'idle');
    assert.equal(ok.body.capabilities.vision.available, true);
    assert.equal(ok.body.capabilities.rerank.model, 'qwen2.5:7b-instruct');

    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: ['qwen2.5vl:3b', 'qwen2.5:7b-instruct'],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
          },
          gpuLock: 'recovery_required',
          ollamaReachable: true,
          gpuMemoryMiB: { total: 6144, free: 5800 },
        };
      },
    });
    const recovery = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(recovery.body.enhancedAvailable, false);
    assert.equal(recovery.body.gpu.status, 'recovery_required');
    assert.equal(recovery.body.capabilities.vision.status, 'recovery_required');
    assert.equal(recovery.body.capabilities.vision.reasonCode, 'gpu_recovery_required');

    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: ['qwen2.5vl:3b', 'qwen2.5:7b-instruct'],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
          },
          gpuLock: 'busy',
          ollamaReachable: true,
        };
      },
    });
    const busy = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(busy.body.gpu.status, 'busy');
    assert.equal(busy.body.capabilities.vision.status, 'busy');
    assert.equal(busy.body.capabilities.vision.reasonCode, 'gpu_busy');

    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: ['qwen2.5vl:3b'],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
          },
          gpuLock: 'idle',
          ollamaReachable: true,
        };
      },
    });
    const missing = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(missing.body.capabilities.vision.status, 'available');
    assert.equal(missing.body.capabilities.rerank.status, 'missing_model');
    assert.equal(missing.body.capabilities.rerank.reasonCode, 'missing_model');

    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: [],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
          },
          gpuLock: 'idle',
          ollamaReachable: false,
        };
      },
    });
    const providerDown = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(providerDown.body.ollamaReachable, false);
    assert.equal(providerDown.body.capabilities.vision.reasonCode, 'provider_unavailable');

    app.set('engineClient', {
      async health() { throw new Error('Connection refused'); },
    });
    const down = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(down.status, 200);
    assert.equal(down.body.engineReachable, false);
    assert.equal(down.body.enhancedAvailable, false);
    assert.equal(down.body.capabilities.vision.reasonCode, 'engine_unreachable');
    assert.match(down.body.capabilities.vision.reason, /Connection refused/);
  } finally {
    app.set('engineClient', originalEngine);
  }
});

for (const provider of ['ollama', 'gemini']) test('enhanced mode runs vision and rerank with '+provider+' across retry', async () => {
  const account = await fixture();
  const { key, url, owner } = account;
  const word = { w: 'chase', s: 1, e: 2, c: 0.95 };
  const signals = {
    version: 'signals.v1', duration: 30, audioObservedBins: 30,
    signals: { audio_energy: Array(30).fill(0.6), motion: Array(30).fill(0.7), transcript_hype: Array(30).fill(0.5) },
    provisionalHype: Array(30).fill(0.6), candidates: [{ start: 0, end: 20, score: 0.7 }],
  };
  const label = {
    frameIndex: 0, timestamp: 0, confidenceLabel: 'LOW-CONFIDENCE',
    label: {
      event: 'police_chase', intensity: 8, confidence: 0.85,
      visible: ['wanted_indicator', 'police_vehicle'],
      caption_idea: 'Wanted stars spike', notes: 'Two cruisers pursuing.',
    },
  };
  const submitted = [], payloads = new Map();
  let scoreAttempts = 0;
  const engine = {
    async submit(payload) {
      const id = randomUUID();
      submitted.push(payload);
      payloads.set(id, payload);
      return id;
    },
    async poll(id, stage) {
      const payload = payloads.get(id);
      if (stage === 'transcribe') return { words: [word] };
      if (stage === 'scenes') return { scenes: [{ index: 0, start: 0, end: 30 }] };
      if (stage === 'signals') return signals;
      if (stage === 'vision') {
        assert.equal(payload.params.useOllamaOnly, provider === 'ollama');
        assert.equal(payload.params.provider ?? 'ollama', provider);
        assert.equal(payload.params.allowPartial, true);
        assert.equal(payload.params.maxFrames, 8);
        return {
          videoHash: 'a'.repeat(64), promptVersion: 'gta-vision-v1',
          requestedFrames: 2, failedFrames: [{ frameIndex: 60, timestamp: 2, error: 'Invalid JSON output' }],
          providerUsed: provider,
          modelUsed: provider === 'gemini' ? 'gemini-3.5-flash' : 'qwen2.5vl:3b',
          coverage: { sampledWindows: 1, totalWindows: 1 },
          labels: [label],
        };
      }
      assert.equal(stage, 'score');
      assert.equal(payload.params.provider ?? 'ollama', provider);
      scoreAttempts += 1;
      if (scoreAttempts <= 3) throw new EngineError('Temporary rerank failure', 'failed');
      assert.equal(payload.params.rerank, true);
      assert.deepEqual(payload.params.labels, [label]);
      return {
        version: 'scoring.v1', promptVersion: 'moment-rerank.v1', videoId: payload.videoId,
        rerankEnabled: true,
        rerankSummary: { status: 'completed', attempted: 1, completed: 1, failed: 0, errors: [] },
        skipped: [],
        moments: [{
          candidateId: 'candidate-00000000', eventId: 'police_chase', start: 0, end: 20,
          state: 'suggested', origin: 'ai', designation: 'AI SUGGESTED', confidenceLabel: 'LOW-CONFIDENCE',
          visionConfidence: 0.85, finalScore: 0.77,
          components: { audio: 0.6, motion: 0.7, transcript: 0.5, vision: 0.8, rerank: 0.9 },
          subScores: { hook: 0.85, flow: 0.9, payoff: 0.95, fit: 1.0 }, rerankStatus: 'completed',
          reasons: ['High intensity pursuit.', 'Clear payoff ending.'],
        }],
      };
    },
  };

  const job = await enqueue(account, { mode: 'enhanced', provider });
  for (let attemptsMade = 0; attemptsMade < 3; attemptsMade++) {
    await assert.rejects(processAnalysisJob({ ...job, attemptsMade }, { engine }), /Temporary rerank failure/);
  }
  const failed = await request(app).get(`${url}/analysis`).set(owner);
  assert.equal(failed.body.analysis.mode, 'enhanced');
  assert.equal(failed.body.analysis.status, 'failed');
  assert.equal(failed.body.analysis.stages.find((s) => s.name === 'vision').status, 'partial');

  // Simulate an already-confirmed moment on this run and confirm retry preserves it + completes score.
  await Moment.create({
    ...key, analysisRunId: job.data.runId, candidateId: 'candidate-00000000',
    start: 1, end: 18, state: 'confirmed', origin: 'ai', category: 'police_chase', score: 0.5,
  });
  const retry = await enqueue(account, { retryRunId: job.data.runId });
  await processAnalysisJob(retry, { engine });
  const done = await request(app).get(`${url}/analysis`).set(owner);
  assert.equal(done.body.analysis.mode, 'enhanced');
  assert.equal(done.body.analysis.provider, provider);
  assert.equal(done.body.analysis.status, 'completed');
  assert.equal(done.body.analysis.stages.find((s) => s.name === 'rerank').status, 'completed');
  assert.equal(done.body.analysis.visionSummary.labeledFrames, 1);
  assert.equal(done.body.analysis.visionSummary.providerUsed, provider);
  assert.equal(done.body.analysis.visionSummary.modelUsed, provider === 'gemini' ? 'gemini-3.5-flash' : 'qwen2.5vl:3b');
  assert.deepEqual(done.body.analysis.visionSummary.coverage, { sampledWindows: 1, totalWindows: 1 });
  assert.equal(done.body.analysis.provenance.visionModel, provider === 'gemini' ? 'gemini-3.5-flash' : 'qwen2.5vl:3b');
  assert.deepEqual(done.body.analysis.provenance.visionCoverage, { sampledWindows: 1, totalWindows: 1 });
  assert.equal(done.body.analysis.rerankSummary.completed, 1);
  const storedMoment = await Moment.findOne({ ...key, analysisRunId: job.data.runId, candidateId: 'candidate-00000000' }).lean();
  assert.equal(storedMoment.state, 'confirmed');
  assert.equal(storedMoment.start, 1);
});

test('enhanced mode falls back truthfully to deterministic scoring when vision and rerank fail', async () => {
  const account = await fixture();
  const { url, owner } = account;
  const word = { w: 'crash', s: 1, e: 2, c: 0.9 };
  const signals = {
    version: 'signals.v1', duration: 30, audioObservedBins: 30,
    signals: { audio_energy: Array(30).fill(0.5), motion: Array(30).fill(0.5), transcript_hype: Array(30).fill(0.5) },
    provisionalHype: Array(30).fill(0.5), candidates: [{ start: 0, end: 20, score: 0.5 }],
  };
  const payloads = new Map();
  const engine = {
    async submit(payload) {
      const id = randomUUID();
      payloads.set(id, payload);
      return id;
    },
    async poll(id, stage) {
      const payload = payloads.get(id);
      if (stage === 'transcribe') return { words: [word] };
      if (stage === 'scenes') return { scenes: [{ index: 0, start: 0, end: 30 }] };
      if (stage === 'signals') return signals;
      if (stage === 'vision') throw new EngineError('Ollama error: model requires more system memory', 'failed');
      assert.deepEqual(payload.params.labels, []);
      return {
        version: 'scoring.v1', promptVersion: 'moment-rerank.v1', videoId: payload.videoId,
        rerankEnabled: true,
        rerankSummary: {
          status: 'unavailable', attempted: 1, completed: 0, failed: 1,
          errors: ['Invalid rerank candidate IDs'],
        },
        skipped: [],
        moments: [{
          candidateId: 'candidate-00000000', eventId: 'none', start: 0, end: 20,
          state: 'suggested', origin: 'ai', designation: 'AI SUGGESTED',
          visionConfidence: null, finalScore: 0.5,
          components: { audio: 0.5, motion: 0.5, transcript: 0.5 },
          subScores: { hook: null, flow: null, payoff: null, fit: null }, rerankStatus: 'unavailable',
          reasons: ['Observed components: audio, transcript, motion', 'Invalid rerank candidate IDs'],
        }],
      };
    },
  };

  const job = await enqueue(account, { mode: 'enhanced' });
  await processAnalysisJob(job, { engine });
  const res = await request(app).get(`${url}/analysis`).set(owner);
  assert.equal(res.body.analysis.status, 'completed');
  const visionStage = res.body.analysis.stages.find((s) => s.name === 'vision');
  const rerankStage = res.body.analysis.stages.find((s) => s.name === 'rerank');
  assert.equal(visionStage.status, 'failed');
  assert.match(visionStage.error, /requires more system memory/);
  assert.equal(rerankStage.status, 'unavailable');
  assert.match(rerankStage.error, /Invalid rerank candidate IDs/);
  const moments = (await request(app).get(`${url}/moments`).set(owner)).body.moments;
  assert.equal(moments.length, 1);
  assert.equal(moments[0].designation, 'AI SUGGESTED');
  assert.equal(moments[0].rerankStatus, 'unavailable');
});

test('enhanced mode distinguishes zero valid vision frames (failed) and short-video skipped rerank', async () => {
  const account = await fixture();
  const { url, owner } = account;
  const word = { w: 'drift', s: 1, e: 2, c: 0.9 };
  const signals = {
    version: 'signals.v1', duration: 14.1, audioObservedBins: 15,
    signals: { audio_energy: Array(15).fill(0.5), motion: Array(15).fill(0.5), transcript_hype: Array(15).fill(0.5) },
    provisionalHype: Array(15).fill(0.5), candidates: [{ start: 0.5, end: 8.5, score: 0.6 }],
  };
  const payloads = new Map();
  const engine = {
    async submit(payload) {
      const id = randomUUID();
      payloads.set(id, payload);
      return id;
    },
    async poll(id, stage) {
      const payload = payloads.get(id);
      if (stage === 'transcribe') return { words: [word] };
      if (stage === 'scenes') return { scenes: [{ index: 0, start: 0, end: 14.1 }] };
      if (stage === 'signals') return signals;
      if (stage === 'vision') {
        return {
          videoHash: 'b'.repeat(64), promptVersion: 'gta-vision-v1', requestedFrames: 4,
          failedFrames: [15, 75, 135, 195].map((frameIndex, i) => ({
            frameIndex, timestamp: 0.5 + i * 2, error: 'Invalid JSON output after one retry',
          })),
          labels: [],
        };
      }
      assert.deepEqual(payload.params.labels, []);
      return {
        version: 'scoring.v1', promptVersion: 'moment-rerank.v1', videoId: payload.videoId,
        rerankEnabled: true,
        rerankSummary: { status: 'skipped', attempted: 0, completed: 0, failed: 0, errors: [] },
        skipped: [{ candidateId: 'candidate-00000000', reason: 'source_shorter_than_minimum' }],
        moments: [],
      };
    },
  };

  const job = await enqueue(account, { mode: 'enhanced' });
  await processAnalysisJob(job, { engine });
  const res = await request(app).get(`${url}/analysis`).set(owner);
  assert.equal(res.body.analysis.status, 'completed');
  const visionStage = res.body.analysis.stages.find((s) => s.name === 'vision');
  const rerankStage = res.body.analysis.stages.find((s) => s.name === 'rerank');
  assert.equal(visionStage.status, 'failed');
  assert.match(visionStage.error, /4 of 4 frames failed validation; kept 0 labeled frames/);
  assert.equal(res.body.analysis.visionSummary.labeledFrames, 0);
  assert.equal(rerankStage.status, 'skipped');
  assert.match(rerankStage.error, /under the 15s minimum clip length/);
});

test('eligible synthetic gameplay Moment opens a saved Editor draft after owner confirmation', async t => {
  const {mkdir,unlink} = await import('node:fs/promises');
  const {execFileSync} = await import('node:child_process');
  const {Short} = await import('../src/models/shorts.js');
  await Short.init();
  const account = await fixture();
  await mkdir(mediaRoot,{recursive:true});
  const source = path.join(mediaRoot,randomUUID()+'.mp4');
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=160x90:r=24:d=30',
    '-f','lavfi','-i','anullsrc','-t','30','-c:v','libx264','-c:a','aac',source]);
  t.after(()=>unlink(source));
  await Video.updateOne({_id:account.key.videoId,userId:account.key.userId},{$set:{filePath:source}});
  await processAnalysisJob(await enqueue(account),{engine:mockedEngine()});
  const [moment] = (await request(app).get(account.url+'/moments').set(account.owner).expect(200)).body.moments;
  assert.equal(moment.end-moment.start,20);
  const url = '/api/moments/'+moment._id;
  await request(app).post(url+'/shorts').set(account.owner).send({}).expect(409);
  await request(app).patch(url).set(account.owner).send({state:'confirmed'}).expect(200);
  const {short} = (await request(app).post(url+'/shorts').set(account.owner).send({}).expect(201)).body;
  const {edl} = (await request(app).get('/api/edits/'+short.editId).set(account.owner).expect(200)).body;
  assert.equal(edl.duration,20);
  assert.equal(edl.assets[0].path,'video:'+account.key.videoId);
});


test('capabilities endpoint reports Gemini availability, missing model, GPU independence, and engine failure cleanly', async () => {
  const { owner } = await fixture();
  const originalEngine = app.get('engineClient');
  try {
    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: [],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
            gemini: {
              status: 'unavailable',
              availableModels: ['gemini-2.5-flash'],
              configuredModels: { model: 'gemini-3.5-flash' },
            },
          },
          gpuLock: 'idle',
          ollamaReachable: false,
        };
      },
    });
    const missing = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(missing.body.gemini.status, 'unavailable');
    assert.equal(missing.body.gemini.model, 'gemini-3.5-flash');
    assert.equal(missing.body.gemini.reasonCode, 'missing_model');

    app.set('engineClient', {
      async health() {
        return {
          providers: {
            ollama: {
              status: 'unavailable',
              availableModels: [],
              configuredModels: { vision: 'qwen2.5vl:3b', text: 'qwen2.5:7b-instruct' },
            },
            gemini: {
              status: 'available',
              availableModels: ['gemini-3.5-flash'],
              configuredModels: { model: 'gemini-3.5-flash' },
            },
          },
          gpuLock: 'recovery_required',
          ollamaReachable: true,
        };
      },
    });
    const geminiReadyDuringGpuRecovery = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(geminiReadyDuringGpuRecovery.body.enhancedAvailable, false);
    assert.equal(geminiReadyDuringGpuRecovery.body.gemini.status, 'available');
    assert.equal(geminiReadyDuringGpuRecovery.body.gemini.available, true);
    assert.equal(geminiReadyDuringGpuRecovery.body.gemini.model, 'gemini-3.5-flash');

    app.set('engineClient', {
      async health() { throw new Error('Connection refused'); },
    });
    const down = await request(app).get('/api/analysis/capabilities').set(owner);
    assert.equal(down.body.engineReachable, false);
    assert.equal(down.body.gemini.status, 'unavailable');
    assert.equal(down.body.gemini.reasonCode, 'engine_unreachable');
    assert.match(down.body.gemini.reason, /Connection refused/);
  } finally {
    app.set('engineClient', originalEngine);
  }
});


test('provenance requires actual provider evidence and distinguishes baseline and partial enhancement', async () => {
  const { publicRun } = await import('../src/modules/analysis/analysis.routes.js');
  const run = { mode: 'enhanced', params: { provider: 'ollama' }, status: 'completed', stages: [{ name: 'score', status: 'completed' }] };
  assert.equal(publicRun(run).provenance.actualProvider, null);
  assert.equal(publicRun(run).provenance.enhancementStatus, 'unknown');
  assert.equal(publicRun({ ...run, mode: 'standard' }).provenance.actualProvider, 'baseline');
  const fallback = { ...run, rerank: { providerUsed: 'baseline', completed: 0, fallbackUsed: true, fallbackReason: 'unavailable' } };
  assert.equal(publicRun(fallback).provenance.actualProvider, 'baseline');
  assert.equal(publicRun(fallback).provenance.enhancementStatus, 'baseline');
  const enhanced = { ...run, vision: { labeledFrames: 3, providerUsed: 'ollama' }, rerank: { completed: 1, providerUsed: 'ollama' } };
  assert.equal(publicRun(enhanced).provenance.actualProvider, 'ollama');
  assert.equal(publicRun(enhanced).provenance.enhancementStatus, 'successful');
  assert.equal(publicRun({ ...enhanced, stages: [...run.stages, { name: 'vision', status: 'partial' }] }).provenance.enhancementStatus, 'partial');
});
