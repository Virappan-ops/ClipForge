import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, access, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { before, after } from 'node:test';
import mongoose from 'mongoose';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import request from 'supertest';

const root = await mkdtemp(path.join(tmpdir(), 'cf-storage-lifecycle-'));
await mkdir(path.join(root, 'uploads'));
Object.assign(process.env, { NODE_ENV: 'test', MEDIA_ROOT: root,
  MONGO_URI: 'mongodb://127.0.0.1:27017/cf_storage_lifecycle_' + randomUUID().replaceAll('-', ''),
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  CLIPFORGE_QUEUE_PREFIX: 'lifecycle-' + randomUUID(),
});
const { User } = await import('../src/models/user.js');
const { Video, VideoLease, VideoDeletionJournal, IngestOutbox } = await import('../src/models/media.js');
const { Short, Edit } = await import('../src/models/shorts.js');
const { Post } = await import('../src/models/social.js');
const { Job } = await import('../src/models/operations.js');
const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { deleteShortForUser, recoverShortDeletion } = await import('../src/modules/shorts/shorts.delete.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { createIngestOutbox, ingestJobId } = await import('../src/jobs/ingestOutbox.js');
const { dispatchIngestOutbox, processIngestJob } = await import('../src/jobs/ingestWorker.js');
const { claimVideoLease, releaseVideoLease } = await import('../src/jobs/videoLease.js');
const { attemptPath, discardAttempt } = await import('../src/modules/shorts/shorts.media.js');
const { shortEdl } = await import('../src/modules/shorts/edl.js');
const { addRenderDelivery, openRenderQueue } = await import('../src/jobs/renderQueue.js');
const { recoverShortPublishing } = await import('../src/modules/social/publish.service.js');
const { storageUsage } = await import('../src/modules/videos/storageUsage.js');
const { probeVideo } = await import('../src/modules/videos/videos.storage.js');
const redis = new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue('clipforge-ingest', { connection: redis });

before(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  await Promise.all([Short.init(), VideoLease.init(), IngestOutbox.init(), Post.init()]);
  await queue.waitUntilReady();
});
after(async () => {
  // Dedicated Redis for this suite; never run this against application Redis.
  await queue.close();
  redis.disconnect();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  await rm(root, { recursive: true, force: true });
});

async function fixture(status = 'ready') {
  const user = await User.create({ email: randomUUID() + '@example.test', passwordHash: 'unused', name: 'Disposable' });
  const filePath = path.join(root, 'uploads', randomUUID() + '.mp4');
  await writeFile(filePath, 'owned synthetic bytes');
  const video = await Video.create({ userId: user._id, title: 'Fixture', filePath, status: 'ready', sourceType: 'upload' });
  const short = await Short.create({ userId: user._id, videoId: video._id, status, delivery: 1, attempt: 1, layout: 'gameplay_full' });
  const token = randomUUID();
  const output = await attemptPath(short, token, { create: true });
  await writeFile(output, 'synthetic render bytes');
  await mkdir(output + '.captions');
  await writeFile(path.join(output + '.captions', 'captions.ass'), 'disposable');
  const edit = await Edit.create({ userId: user._id, shortId: short._id, edl: shortEdl({ videoId: video._id,
    momentId: new mongoose.Types.ObjectId(), start: 0, end: 16, layout: 'gameplay_full' }, 20) });
  await Short.updateOne({ userId: user._id, _id: short._id }, { $set: { attemptToken: token, renderPath: output, editId: edit._id, thumbPath: filePath } });
  return { user, video, short, token, output, edit };
}

test('Short deletion removes actual output/captions and unshared Edit, preserves source, history, exports and foreign files; API replay is idempotent', async () => {
  const a = await fixture();
  const b = await fixture();
  const independent = path.join(root, 'independent-copy.mp4');
  await writeFile(independent, 'independent retained copy');
  const post = await Post.create({ userId: a.user._id, shortId: a.short._id, status: 'private_review', remoteId: 'retained-history' });
  const beforeBytes = (await storageUsage(a.user)).managedBytes;
  const foreign = 'Bearer ' + await signAccessToken(b.user.id);
  await request(app).delete('/api/shorts/' + a.short.id).set('Authorization', foreign).expect(404);
  await access(a.output);
  const auth = 'Bearer ' + await signAccessToken(a.user.id);
  await request(app).delete('/api/shorts/' + a.short.id).set('Authorization', auth).expect(200);
  await request(app).delete('/api/shorts/' + a.short.id).set('Authorization', auth).expect(200);
  await assert.rejects(access(a.output), { code: 'ENOENT' });
  await assert.rejects(access(a.output + '.captions'), { code: 'ENOENT' });
  assert.equal(await Edit.exists({ userId: a.user._id, _id: a.edit._id }), null);
  await access(a.video.filePath); await access(b.output); await access(independent);
  assert.ok(await Post.exists({ userId: a.user._id, _id: post._id, remoteId: 'retained-history' }));
  assert.equal((await Short.findById(a.short._id)).status, 'deleted');
  assert.ok((await storageUsage(a.user)).managedBytes < beforeBytes);
});

test('Short deletion retains shared Edit and refuses render/save/publishing admission or uncertain remote state', async () => {
  const f = await fixture();
  const shared = await Short.create({ userId: f.user._id, videoId: f.video._id, status: 'draft', editId: f.edit._id });
  for (const patch of [ { status: 'rendering' }, { status: 'approved' }, { status: 'draft', editSave: { token: randomUUID() } },
    { status: 'ready', publishingClaims: [randomUUID()] } ]) {
    await Short.updateOne({ _id: f.short._id }, { $set: patch });
    await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SHORT_IN_USE' });
    await Short.updateOne({ _id: f.short._id }, { $unset: { editSave: 1, publishingClaims: 1 } });
  }
  await Short.updateOne({ _id: f.short._id }, { $set: { status: 'ready' } });
  const post = await Post.create({ userId: f.user._id, shortId: f.short._id, status: 'needs_review' });
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SHORT_IN_USE' });
  assert.equal((await Short.findById(f.short._id)).status, 'ready');
  await Post.deleteOne({ _id: post._id, userId: f.user._id });
  const failed = await Post.create({ userId: f.user._id, shortId: f.short._id, status: 'failed', uploadRetry: 'restart', offset: 0 });
  await deleteShortForUser(f.user._id, f.short._id);
  assert.ok(await Edit.exists({ _id: f.edit._id }));
  assert.ok(await Short.exists({ _id: shared._id }));
  assert.ok(await Post.exists({ userId: f.user._id, _id: failed._id, status: 'failed' }));
});

test('Short cleanup failure retains manifest; exact-token offline recovery rejects foreign and stale tokens, then resumes', async () => {
  const f = await fixture();
  const failure = Object.assign(new Error('simulated uncertain database acknowledgement'), { name: 'MongoNetworkError' });
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id, { removeAttempt: async () => { throw failure; } }), /uncertain/);
  const row = await Short.findById(f.short._id).lean();
  assert.equal(row.status, 'deleting');
  assert.ok(row.deletion.cleanupToken);
  await access(f.output);
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SHORT_IN_USE' });
  await assert.rejects(recoverShortDeletion({ userId: new mongoose.Types.ObjectId(), shortId: f.short._id,
    expectedToken: row.deletion.cleanupToken, confirmExecutorsStopped: true }));
  await assert.rejects(recoverShortDeletion({ userId: f.user._id, shortId: f.short._id, expectedToken: 'wrong', confirmExecutorsStopped: true }));
  await recoverShortDeletion({ userId: f.user._id, shortId: f.short._id, expectedToken: row.deletion.cleanupToken, confirmExecutorsStopped: true });
  await deleteShortForUser(f.user._id, f.short._id, { removeAttempt: discardAttempt });
  await assert.rejects(access(f.output), { code: 'ENOENT' });
});

test('pending ingest deletion removes exact real BullMQ deliveries/outbox/progress; stale jobs skip and foreign work survives', async () => {
  const f = await fixture(); const other = await fixture();
  await Short.deleteMany({ userId: f.user._id }); await Edit.deleteMany({ userId: f.user._id });
  const a = await createIngestOutbox(f.user._id, f.video._id);
  const b = await createIngestOutbox(other.user._id, other.video._id);
  await dispatchIngestOutbox(queue);
  assert.ok(await queue.getJob(ingestJobId(a, 'probe')));
  await deleteVideoForUser(f.user._id, f.video._id);
  assert.equal(await queue.getJob(ingestJobId(a, 'probe')), undefined);
  assert.equal(await IngestOutbox.exists({ userId: f.user._id, videoId: f.video._id }), null);
  assert.equal(await Job.exists({ userId: f.user._id, refId: f.video._id, queue: 'ingest' }), null);
  assert.ok(await queue.getJob(ingestJobId(b, 'probe')));
  assert.equal((await processIngestJob({ data: { userId: f.user.id, videoId: f.video.id, outboxId: a.id, generationId: a.generationId, step: 'probe' } })).skipped, 'outbox missing');
  await assert.rejects(access(f.video.filePath), { code: 'ENOENT' });
});

test('active source executor prevents deletion; interrupted locked-job cleanup retains journal and resumes after worker completion', async () => {
  const f = await fixture();
  await Short.deleteMany({ userId: f.user._id }); await Edit.deleteMany({ userId: f.user._id });
  const lease = await claimVideoLease(f.user._id, f.video._id, 'ingest');
  await assert.rejects(deleteVideoForUser(f.user._id, f.video._id), { status: 409 });
  await access(f.video.filePath);
  await releaseVideoLease(lease);
  const box = await createIngestOutbox(f.user._id, f.video._id);
  let finish; let started;
  const startedPromise = new Promise(resolve => { started = resolve; });
  const work = new Promise(resolve => { finish = resolve; });
  const activeQueue = new Queue('clipforge-ingest', { connection: redis });
  const worker = new Worker('clipforge-ingest', async job => {
    if (job.id === ingestJobId(box, 'probe')) { started(); await work; }
  }, { connection: redis });
  try {
    await activeQueue.add('probe', { userId: f.user.id, videoId: f.video.id, outboxId: box.id,
      generationId: box.generationId, step: 'probe' }, { jobId: ingestJobId(box, 'probe') });
    await Promise.race([startedPromise, new Promise((_, reject) => setTimeout(() => reject(new Error('worker did not claim')), 5000).unref())]);
    await assert.rejects(deleteVideoForUser(f.user._id, f.video._id), /locked|remove/i);
    assert.ok(await VideoDeletionJournal.exists({ userId: f.user._id, videoId: f.video._id }));
  } finally { finish(); await worker.close(); await activeQueue.close(); }
  await deleteVideoForUser(f.user._id, f.video._id);
  assert.equal(await VideoDeletionJournal.exists({ userId: f.user._id, videoId: f.video._id }), null);
  assert.equal(await queue.getJob(ingestJobId(box, 'probe')), undefined);
});

test('real completed render delivery is removed without affecting a newer owner delivery', async () => {
  const f = await fixture(); const other = await fixture();
  const channel = openRenderQueue();
  try {
    await channel.ready();
    await channel.queue.add('render', { userId: f.user.id, shortId: f.short.id }, { jobId: 'delete-' + f.short.id });
    await channel.queue.add('render', { userId: other.user.id, shortId: other.short.id }, { jobId: 'keep-' + other.short.id });
    await deleteShortForUser(f.user._id, f.short._id);
    assert.equal(await channel.queue.getJob('delete-' + f.short.id), undefined);
    assert.ok(await channel.queue.getJob('keep-' + other.short.id));
  } finally { await channel.close(); }
});

test('crash after output cleanup preserves manifest and safely resumes; concurrent cleanup cannot take over', async () => {
  const f = await fixture();
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id, { removeAttempt: async (...args) => {
    await discardAttempt(...args);
    throw Object.assign(new Error('crash boundary after unlink'), { name: 'MongoNetworkError' });
  } }), /crash boundary/);
  await assert.rejects(access(f.output), { code: 'ENOENT' });
  const row = await Short.findById(f.short._id).lean();
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SHORT_IN_USE' });
  await recoverShortDeletion({ userId: f.user._id, shortId: f.short._id, expectedToken: row.deletion.cleanupToken, confirmExecutorsStopped: true });
  await deleteShortForUser(f.user._id, f.short._id);
  assert.equal((await Short.findById(f.short._id)).status, 'deleted');
});

test('publication claim recovery is exact-owner/token, requires stopped executors and preserves newer claims', async () => {
  const f = await fixture();
  const old = randomUUID(), newer = randomUUID();
  await Short.updateOne({ _id: f.short._id }, { $set: { publishingClaims: [old, newer] } });
  const input = { userId: f.user._id, shortId: f.short._id, expectedToken: old, confirmExecutorsStopped: true };
  await assert.rejects(recoverShortPublishing({ ...input, confirmExecutorsStopped: false }));
  await assert.rejects(recoverShortPublishing({ ...input, userId: new mongoose.Types.ObjectId() }));
  await assert.rejects(recoverShortPublishing({ ...input, expectedToken: randomUUID() }));
  const uncertain = await Post.create({ userId: f.user._id, shortId: f.short._id, status: 'needs_review' });
  await assert.rejects(recoverShortPublishing(input));
  await Post.deleteOne({ userId: f.user._id, _id: uncertain._id });
  await recoverShortPublishing(input);
  assert.deepEqual((await Short.findById(f.short._id)).publishingClaims, [newer]);
  await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SHORT_IN_USE' });
});

test('completed ingest cleanup failure retains journal and outbox until exact scoped retry succeeds', async () => {
  const f = await fixture();
  await Short.deleteMany({ userId: f.user._id }); await Edit.deleteMany({ userId: f.user._id });
  const box = await createIngestOutbox(f.user._id, f.video._id);
  await IngestOutbox.updateOne({ _id: box._id, userId: f.user._id }, { $set: { steps: { probe: 'completed', thumbnail: 'completed', proxy: 'completed', audio: 'completed' } } });
  await Job.create({ userId: f.user._id, queue: 'ingest', refType: 'Video', refId: f.video._id, outboxId: box._id, type: 'probe', state: 'completed' });
  const original = IngestOutbox.deleteOne;
  IngestOutbox.deleteOne = async () => { throw new Error('injected outbox cleanup failure'); };
  try { await assert.rejects(deleteVideoForUser(f.user._id, f.video._id), /injected outbox/); }
  finally { IngestOutbox.deleteOne = original; }
  assert.ok(await VideoDeletionJournal.exists({ userId: f.user._id, videoId: f.video._id }));
  assert.ok(await IngestOutbox.exists({ userId: f.user._id, videoId: f.video._id }));
  await deleteVideoForUser(f.user._id, f.video._id);
  assert.equal(await IngestOutbox.exists({ userId: f.user._id, videoId: f.video._id }), null);
  assert.equal(await Job.exists({ userId: f.user._id, refId: f.video._id, queue: 'ingest' }), null);
});

test('source deletion cannot cross an in-flight dispatch admission; dispatcher cannot enqueue after deletion', async () => {
  const f = await fixture();
  await Short.deleteMany({ userId: f.user._id }); await Edit.deleteMany({ userId: f.user._id });
  const box = await createIngestOutbox(f.user._id, f.video._id);
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const dispatch = dispatchIngestOutbox({ getJob: id => queue.getJob(id), add: async (...args) => {
    if (args[1].outboxId === box.id) { entered(); await gate; }
    return queue.add(...args);
  } });
  try {
    await started;
    await assert.rejects(deleteVideoForUser(f.user._id, f.video._id), { code: 'SOURCE_ADMISSION_BUSY' });
  } finally { resume(); await dispatch; }
  await deleteVideoForUser(f.user._id, f.video._id);
  await dispatchIngestOutbox(queue);
  assert.equal(await queue.getJob(ingestJobId(box, 'probe')), undefined);
});

test('stale render dispatch cannot enqueue after Short deletion; in-flight enqueue excludes deletion until it is durable', async () => {
  const f = await fixture('approved');
  const row = await Short.findById(f.short._id).lean();
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const channel = openRenderQueue();
  await channel.ready();
  const dispatch = addRenderDelivery({ add: async (...args) => {
    entered(); await gate; return channel.queue.add(...args);
  } }, row);
  try {
    await started;
    await Short.updateOne({ _id: f.short._id, userId: f.user._id }, { $set: { status: 'rejected' } });
    await assert.rejects(deleteShortForUser(f.user._id, f.short._id), { code: 'SOURCE_ADMISSION_BUSY' });
  } finally { resume(); await dispatch; }
  try {
    await deleteShortForUser(f.user._id, f.short._id);
    let calls = 0;
    assert.equal(await addRenderDelivery({ add: () => { calls++; } }, row), false);
    assert.equal(calls, 0);
  } finally { await channel.close(); }
});

test('actual BullMQ ingest processor probes synthetic media and skips a stale delivery after source deletion', async () => {
  const f = await fixture();
  await Short.deleteMany({ userId: f.user._id }); await Edit.deleteMany({ userId: f.user._id });
  await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10',
    '-t', '1', '-c:v', 'libx264', '-an', f.video.filePath], { timeout: 20000, windowsHide: true });
  await Video.updateOne({ userId: f.user._id, _id: f.video._id }, {
    $set: { meta: await probeVideo(f.video.filePath, (await stat(f.video.filePath)).size) },
  });
  const box = await createIngestOutbox(f.user._id, f.video._id);
  const name = 't23-ingest-acceptance-' + randomUUID();
  const realQueue = new Queue(name, { connection: redis });
  const worker = new Worker(name, processIngestJob, { connection: redis });
  const data = { userId: f.user.id, videoId: f.video.id, outboxId: box.id, generationId: box.generationId, step: 'probe' };
  const run = async id => {
    const result = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => { cleanup(); reject(new Error('Actual ingest worker timed out')); }, 15000);
      const completed = (job, value) => { if (job.id === id) { cleanup(); resolve(value); } };
      const failed = (job, error) => { if (job?.id === id) { cleanup(); reject(error); } };
      const cleanup = () => { clearTimeout(timeout); worker.off('completed', completed); worker.off('failed', failed); };
      worker.on('completed', completed); worker.on('failed', failed);
    });
    await realQueue.add('probe', data, { jobId: id, removeOnComplete: true, removeOnFail: true });
    return result;
  };
  try {
    await worker.waitUntilReady();
    await run('initial');
    assert.equal((await IngestOutbox.findById(box._id)).steps.probe, 'completed');
    assert.match((await Video.findById(f.video._id)).ingest.source.sha256, /^[a-f0-9]{64}$/);
    await deleteVideoForUser(f.user._id, f.video._id);
    assert.equal((await run('stale')).skipped, 'outbox missing');
    await assert.rejects(access(f.video.filePath), { code: 'ENOENT' });
  } finally { await worker.close(); await realQueue.close(); }
});
