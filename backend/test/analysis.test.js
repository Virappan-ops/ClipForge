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
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { createEngineClient, EngineError } = await import('../src/jobs/aiEngineClient.js');
const { processAnalysisJob } = await import('../src/jobs/analysisWorker.js');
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
      for (const model of [...models, AnalysisRun]) {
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
