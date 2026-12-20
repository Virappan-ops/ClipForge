import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import mongoose from 'mongoose';

process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/clipforge_t04_test_${randomUUID().replaceAll('-', '')}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { Video, VideoLease, VideoDeletionJournal, IngestOutbox } = await import('../src/models/media.js');
const { mediaRoot, probeVideo } = await import('../src/modules/videos/videos.storage.js');
const { hasAnyVideoReference } = await import('../src/modules/videos/videos.references.js');
const { deleteVideoForUser } = await import('../src/modules/videos/videos.delete.js');
const { claimVideoLease, releaseVideoLease, videoLeaseTtlMs,
  videoLeaseHeartbeatMs } = await import('../src/jobs/videoLease.js');
const { createIngestOutbox } = await import('../src/jobs/ingestOutbox.js');
const { Job } = await import('../src/models/operations.js');
const { dispatchIngestOutbox, processIngestJob } = await import('../src/jobs/ingestWorker.js');
const { ingestStep } = await import('../src/jobs/ingestMedia.js');

async function setup(callback) {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  const source = path.join(mediaRoot, `${randomUUID()}.mp4`);
  let videoId;
  try {
    await promisify(execFile)('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi',
      '-i', 'testsrc2=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
      '-t', '1', '-c:v', 'mpeg4', '-c:a', 'aac', source], { timeout: 20000 });
    const { User } = await import('../src/models/user.js');
    const {_id:userId} = await User.create({email:'ingest@example.test',name:'Fixture',passwordHash:'unused'});
    const meta = await probeVideo(source, (await stat(source)).size);
    const video = await Video.create({ userId, title: 'Synthetic footage', sourceType: 'upload',
      filePath: source, meta, status: 'uploaded' });
    videoId = String(video._id);
    return await callback({ video, userId, source });
  } finally {
    await Video.deleteMany({});
    await VideoLease.deleteMany({});
    await VideoDeletionJournal.deleteMany({});
    await IngestOutbox.deleteMany({});
    await Job.deleteMany({});
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    const entries = await readdir(mediaRoot);
    for (const entry of entries) {
      if (entry === path.basename(source) || (videoId && entry.startsWith(`${videoId}-`))) {
        await rm(path.join(mediaRoot, entry), { force: true });
      }
    }
  }
}

test('ingest probe, thumbnail, five frames, proxy and WAV save paths and metadata', async () => {
  await setup(async ({ video, userId, source }) => {
    const sourceProbe = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries',
      'format=duration,size:stream=codec_name,codec_type,width,height', '-of', 'json', source]);
    console.log('T04 synthetic source ffprobe:', sourceProbe.stdout.trim());
    const outbox = await createIngestOutbox(userId, video._id);
    for (const step of ['probe', 'thumbnail', 'proxy', 'audio']) {
      const result = await processIngestJob({ data: { outboxId: String(outbox._id),
        userId: String(userId), videoId: String(video._id), generationId: outbox.generationId, step } });
      assert.ok(result);
    }
    const saved = await Video.findOne({ _id: video._id, userId }).lean();
    const done = await IngestOutbox.findById(outbox._id).lean();
    assert.match(saved.ingest.source.sha256, /^[a-f0-9]{64}$/);
    assert.equal(saved.ingest.probe.duration, saved.meta.duration);
    assert.equal(saved.stripPaths.length, 5);
    assert.deepEqual(Object.values(done.steps), ['completed', 'completed', 'completed', 'completed']);
    const progress = await Job.find({ userId, outboxId: outbox._id }).sort({ type: 1 }).lean();
    assert.deepEqual(progress.map((item) => item.type), ['audio', 'probe', 'proxy', 'thumbnail']);
    assert.ok(progress.every((item) => item.state === 'completed' && item.progress === 100));
    for (const generated of [saved.thumbPath, ...saved.stripPaths, saved.proxyPath, saved.audioPath]) {
      assert.equal(path.dirname(generated), path.resolve(mediaRoot));
      assert.equal(await hasAnyVideoReference(generated), true);
    }
    const probe = await promisify(execFile)('ffprobe', ['-v', 'error', '-show_entries',
      'stream=codec_name,codec_type,width,height,avg_frame_rate,r_frame_rate', '-of', 'json', saved.proxyPath]);
    const streams = JSON.parse(probe.stdout).streams;
    const videoStream = streams.find((stream) => stream.codec_type === 'video');
    const audioStream = streams.find((stream) => stream.codec_type === 'audio');
    assert.equal(videoStream.codec_name, 'h264');
    assert.equal(audioStream.codec_name, 'aac');
    assert.equal(videoStream.width, 1280);
    assert.equal(videoStream.height, 720);
    const [fpsNumerator, fpsDenominator] = videoStream.avg_frame_rate.split('/').map(Number);
    assert.equal(fpsNumerator / fpsDenominator, 30);
    console.log('T04 synthetic sample ffprobe:', probe.stdout.trim());
    console.log('T04 generated paths:', JSON.stringify({ thumbPath: saved.thumbPath,
      stripPaths: saved.stripPaths, proxyPath: saved.proxyPath, audioPath: saved.audioPath }));
    console.log('T04 saved metadata:', JSON.stringify({ meta: saved.meta, ingest: saved.ingest }));
    const allPaths = [saved.filePath, saved.thumbPath, ...saved.stripPaths,
      saved.proxyPath, saved.audioPath];
    await deleteVideoForUser(userId, video._id);
    assert.equal(await Video.exists({ _id: video._id, userId }), null);
    for (const filePath of allPaths) await assert.rejects(stat(filePath), { code: 'ENOENT' });
  });
});

test('ingest lease atomically blocks DELETE and expired lease needs offline recovery', async () => {
  await setup(async ({ video, userId }) => {
    assert.equal(videoLeaseTtlMs, 60_000);
    assert.equal(videoLeaseHeartbeatMs, 15_000);
    const lease = await claimVideoLease(userId, video._id, 'ingest');
    await assert.rejects(deleteVideoForUser(userId, video._id),
      (error) => error.status === 409 && error.code === 'DELETE_IN_PROGRESS');
    await VideoLease.updateOne({ _id: lease._id, userId, videoId: video._id },
      { $set: { leaseUntil: new Date(0) } });
    await assert.rejects(deleteVideoForUser(userId, video._id),
      (error) => error.status === 409 && error.code === 'NEEDS_RECOVERY');
    assert.equal(await Video.exists({ _id: video._id, userId }) !== null, true);
    await releaseVideoLease(lease);
  });
});

test('outbox survives Redis add failure and dispatch does not duplicate queued work', async () => {
  await setup(async ({ video, userId }) => {
    const outbox = await createIngestOutbox(userId, video._id);
    await assert.rejects(dispatchIngestOutbox({ getJob: async () => null,
      add: async () => { throw new Error('Redis unavailable'); } }), /Redis unavailable/);
    assert.equal((await IngestOutbox.findById(outbox._id)).steps.probe, 'pending');
    const jobs = new Map();
    const queue = { getJob: async (id) => jobs.get(id), add: async (name, data, options) => {
      jobs.set(options.jobId, { name, data });
    } };
    await dispatchIngestOutbox(queue);
    await dispatchIngestOutbox(queue);
    assert.equal(jobs.size, 1);
    assert.equal((await IngestOutbox.findById(outbox._id)).steps.probe, 'queued');
    const progress = await Job.findOne({ userId, outboxId: outbox._id, type: 'probe' }).lean();
    assert.equal(progress.state, 'queued');
    assert.equal(progress.progress, 0);
  });
});

test('ENOSPC derivative creation removes its partial output and never records a completed proxy', async () => {
  await setup(async ({ video, userId }) => {
    const outbox = await createIngestOutbox(userId, video._id);
    await processIngestJob({ data: { outboxId: outbox.id, userId: String(userId), videoId: video.id,
      generationId: outbox.generationId, step: 'probe' } });
    const before = await readdir(mediaRoot);
    const current = await Video.findOne({ _id: video._id, userId });
    await assert.rejects(ingestStep(current, 'proxy', { execute: async (_program, args) => {
      await writeFile(args.at(-1), 'partial proxy');
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    } }), { code: 'ENOSPC' });
    assert.deepEqual(await readdir(mediaRoot), before);
    assert.equal((await Video.findOne({ _id: video._id, userId })).proxyPath, undefined);
    assert.equal((await IngestOutbox.findById(outbox._id)).steps.proxy, 'pending');
  });
});

test('material probe discrepancy preserves validated upload metadata', async () => {
  await setup(async ({ video, userId }) => {
    const outbox = await createIngestOutbox(userId, video._id);
    await Video.updateOne({ _id: video._id, userId }, { $set: { 'meta.width': 999 } });
    await assert.rejects(processIngestJob({ data: { outboxId: String(outbox._id),
      userId: String(userId), videoId: String(video._id), generationId: outbox.generationId,
      step: 'probe' } }), /differs from validated upload metadata/);
    const saved = await Video.findOne({ _id: video._id, userId }).lean();
    assert.equal(saved.meta.width, 999);
    assert.equal(saved.ingest?.probe, undefined);
  });
});
