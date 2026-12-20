import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { after, before } from 'node:test';
import mongoose from 'mongoose';
import request from 'supertest';

const database = `clipforge_timeline_media_${randomUUID().replaceAll('-', '')}`;
process.env.NODE_ENV = 'test';
process.env.MONGO_URI = `mongodb://127.0.0.1:27017/${database}`;
process.env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');

const { app } = await import('../src/app.js');
const { User } = await import('../src/models/user.js');
const { Video, VideoDeletionJournal } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { clearTimelineMediaCaches, invalidateVideoTimelineCache, getVideoFilmstrip } = await import('../src/modules/videos/videos.timelineMedia.js');

const filesToRemove = [];
let owner;
let stranger;
let ownAuth;
let foreignAuth;

function makeWavBuffer({ sampleRate = 16000, seconds = 2, amplitudeAt = () => 0 } = {}) {
  const numSamples = Math.round(sampleRate * seconds);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < numSamples; i++) {
    const val = Math.max(-1, Math.min(1, amplitudeAt(i, sampleRate)));
    buf.writeInt16LE(Math.round(val * 32767), 44 + i * 2);
  }
  return buf;
}

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

before(async () => {
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await mkdir(mediaRoot, { recursive: true });
  [owner, stranger] = await User.create([
    { name: 'Timeline Owner', email: `${randomUUID()}@test.example`, passwordHash: 'unused' },
    { name: 'Timeline Stranger', email: `${randomUUID()}@test.example`, passwordHash: 'unused' },
  ]);
  const [t1, t2] = await Promise.all([signAccessToken(owner.id), signAccessToken(stranger.id)]);
  ownAuth = { Authorization: `Bearer ${t1}` };
  foreignAuth = { Authorization: `Bearer ${t2}` };
});

after(async () => {
  try {
    clearTimelineMediaCaches();
    await Promise.all(filesToRemove.map((f) => unlink(f).catch(() => {})));
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

test('waveform endpoint extracts deterministic PCM peaks, handles silent and audio-free videos, deduplicates requests, and obeys bounds', async () => {
  // Deterministic 2s WAV: 0..1s at 0.1 amplitude, 1..2s at 0.8 amplitude
  const videoId = new mongoose.Types.ObjectId();
  const wavBuf = makeWavBuffer({
    seconds: 2,
    amplitudeAt: (i, sr) => {
      const amp = i < sr ? 0.1 : 0.8;
      return amp * Math.sin((2 * Math.PI * 440 * i) / sr);
    },
  });
  const audioHash = sha256Hex(wavBuf);
  const audioPath = path.join(mediaRoot, `${videoId}-${audioHash.slice(0, 16)}-audio.wav`);
  await writeFile(audioPath, wavBuf);
  filesToRemove.push(audioPath);

  const silentId = new mongoose.Types.ObjectId();
  const silentBuf = makeWavBuffer({ seconds: 1, amplitudeAt: () => 0 });
  const silentHash = sha256Hex(silentBuf);
  const silentPath = path.join(mediaRoot, `${silentId}-${silentHash.slice(0, 16)}-audio.wav`);
  await writeFile(silentPath, silentBuf);
  filesToRemove.push(silentPath);

  const noAudioId = new mongoose.Types.ObjectId();

  await Video.create([
    { _id: videoId, userId: owner._id, title: 'Wave', sourceType: 'upload', audioPath, ingest: { audioHash }, meta: { duration: 2 } },
    { _id: silentId, userId: owner._id, title: 'Silent', sourceType: 'upload', audioPath: silentPath, ingest: { audioHash: silentHash }, meta: { duration: 1 } },
    { _id: noAudioId, userId: owner._id, title: 'NoAudio', sourceType: 'upload', meta: { duration: 3 } },
  ]);

  // Auth & bounds checks
  await request(app).get(`/api/videos/${videoId}/waveform`).expect(401);
  await request(app).get(`/api/videos/${videoId}/waveform`).set(foreignAuth).expect(404);
  await request(app).get(`/api/videos/${videoId}/waveform?buckets=4001`).set(ownAuth).expect(400);
  await request(app).get(`/api/videos/${videoId}/waveform?buckets=0`).set(ownAuth).expect(400);
  await request(app).get(`/api/videos/${videoId}/waveform?start=2&end=1`).set(ownAuth).expect(400);
  await request(app).get(`/api/videos/${videoId}/waveform?start=0&end=5`).set(ownAuth).expect(422);

  // Full waveform & concurrent deduplication
  const concurrent = await Promise.all(
    Array.from({ length: 4 }, () => request(app).get(`/api/videos/${videoId}/waveform?buckets=20`).set(ownAuth).expect(200)),
  );
  const body = concurrent[0].body;
  assert.equal(body.available, true);
  assert.equal(body.silent, false);
  assert.equal(body.buckets, 20);
  assert.equal(body.peaks.length, 20);
  for (const res of concurrent) assert.deepEqual(res.body.peaks, body.peaks);

  const firstHalfMax = Math.max(...body.peaks.slice(0, 10).map(([, mx]) => mx));
  const secondHalfMax = Math.max(...body.peaks.slice(10).map(([, mx]) => mx));
  assert.ok(firstHalfMax > 0.05 && firstHalfMax < 0.25, `expected ~0.1 amplitude in first half, got ${firstHalfMax}`);
  assert.ok(secondHalfMax > 0.7 && secondHalfMax < 0.9, `expected ~0.8 amplitude in second half, got ${secondHalfMax}`);

  // High-res slice path (<=30s with >40 Hz buckets)
  const sliceRes = await request(app).get(`/api/videos/${videoId}/waveform?start=1&end=2&buckets=200`).set(ownAuth).expect(200);
  assert.equal(sliceRes.body.buckets, 200);
  assert.ok(Math.max(...sliceRes.body.peaks.map(([, mx]) => mx)) > 0.7);

  // Silent and audio-free handling
  const silentRes = await request(app).get(`/api/videos/${silentId}/waveform?buckets=10`).set(ownAuth).expect(200);
  assert.equal(silentRes.body.available, true);
  assert.equal(silentRes.body.silent, true);
  assert.ok(silentRes.body.peaks.every(([mn, mx]) => mn === 0 && mx === 0));

  const noAudioRes = await request(app).get(`/api/videos/${noAudioId}/waveform?buckets=10`).set(ownAuth).expect(200);
  assert.equal(noAudioRes.body.available, false);
  assert.equal(noAudioRes.body.reason, 'no_audio');
  assert.deepEqual(noAudioRes.body.peaks, []);

  // Deletion invalidation blocks subsequent cached reads
  invalidateVideoTimelineCache(owner.id, String(videoId));
  await VideoDeletionJournal.create({ userId: owner._id, videoId, operationId: randomUUID(), videoSnapshot: {}, stage: 'prepared' });
  await request(app).get(`/api/videos/${videoId}/waveform?buckets=20`).set(ownAuth).expect(404);
  await VideoDeletionJournal.deleteMany({ userId: owner._id, videoId });
});

test('filmstrip endpoint decodes bounded proxy frames at requested timestamps, deduplicates concurrent calls, and respects deletion safety', async () => {
  const videoId = new mongoose.Types.ObjectId();
  const proxyHash = 'b'.repeat(64);
  const proxyPath = path.join(mediaRoot, `${videoId}-${proxyHash.slice(0, 16)}-proxy.mp4`);
  filesToRemove.push(proxyPath);

  execFileSync('ffmpeg', [
    '-v', 'error',
    '-f', 'lavfi', '-i', 'color=red:s=320x180:d=2',
    '-f', 'lavfi', '-i', 'color=blue:s=320x180:d=2',
    '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
    '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', proxyPath,
  ], { windowsHide: true });

  await Video.create({
    _id: videoId,
    userId: owner._id,
    title: 'Strip Proxy',
    sourceType: 'upload',
    proxyPath,
    ingest: { proxyHash },
    meta: { duration: 4 },
  });

  await request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=4&count=4`).expect(401);
  await request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=4&count=4`).set(foreignAuth).expect(404);
  await request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=4&count=25`).set(ownAuth).expect(400);
  await request(app).get(`/api/videos/${videoId}/filmstrip?start=3&end=1&count=4`).set(ownAuth).expect(400);
  await request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=8&count=4`).set(ownAuth).expect(422);

  // Concurrent deduplicated requests
  await assert.rejects(getVideoFilmstrip(await Video.findOne({ _id: videoId, userId: owner.id }),
    { start: 0, end: 4, count: 4 }, AbortSignal.abort()), { name: 'AbortError' });
  const parallel = await Promise.all(
    Array.from({ length: 3 }, () => request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=4&count=4`).set(ownAuth).expect(200)),
  );
  const strip = parallel[0].body;
  assert.equal(strip.frames.length, 4);
  assert.deepEqual(strip.frames.map((f) => f.t), [0.5, 1.5, 2.5, 3.5]);

  // Decode actual JPEG frame 0 (red) and frame 3 (blue)
  const decodePixel = (dataUrl) => {
    const jpg = Buffer.from(dataUrl.replace(/^data:image\/jpeg;base64,/, ''), 'base64');
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-f', 'mjpeg', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], {
      input: jpg, windowsHide: true,
    });
    return [rgb[0], rgb[1], rgb[2]];
  };
  const px0 = decodePixel(strip.frames[0].dataUrl);
  const px3 = decodePixel(strip.frames[3].dataUrl);
  assert.ok(px0[0] > 180 && px0[2] < 50, `frame 0 should be red, got ${px0}`);
  assert.ok(px3[2] > 180 && px3[0] < 50, `frame 3 should be blue, got ${px3}`);

  // Deletion blocks cached & uncached access
  await Video.updateOne({ _id: videoId }, { $set: { status: 'deleting' } });
  await request(app).get(`/api/videos/${videoId}/filmstrip?start=0&end=4&count=4`).set(ownAuth).expect(404);
});

test('filmstrip client disconnect aborts cleanly without server error logs and releases slot; genuine FFmpeg errors remain observable', async () => {
  const videoId = new mongoose.Types.ObjectId();
  const proxyHash = 'c'.repeat(64);
  const proxyPath = path.join(mediaRoot, `${videoId}-${proxyHash.slice(0, 16)}-proxy.mp4`);
  filesToRemove.push(proxyPath);

  execFileSync('ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'color=green:s=320x180:d=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', proxyPath,
  ], { windowsHide: true });

  await Video.create({
    _id: videoId,
    userId: owner._id,
    title: 'Abort Test Proxy',
    sourceType: 'upload',
    proxyPath,
    ingest: { proxyHash },
    meta: { duration: 4 },
  });

  const { createServer } = await import('node:http');
  const httpServer = createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();

  const loggedErrors = [];
  const origError = console.error;
  console.error = (...args) => loggedErrors.push(args.map(String).join(' '));
  try {
    // 1. Trigger a real HTTP filmstrip request and disconnect mid-flight
    const ac = new AbortController();
    const aborted = fetch(`http://127.0.0.1:${port}/api/videos/${videoId}/filmstrip?start=0&end=4&count=12`, {
      headers: ownAuth,
      signal: ac.signal,
    }).catch((err) => err);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const errResult = await aborted;
    assert.equal(errResult.name, 'AbortError');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(
      loggedErrors.some((line) => /AbortError|ABORT_ERR|Request failed/i.test(line)),
      false,
      `Unexpected AbortError log: ${loggedErrors.join('\n')}`,
    );

    // 2. Slot must be released cleanly so an immediate follow-up filmstrip request succeeds
    const followUp = await fetch(`http://127.0.0.1:${port}/api/videos/${videoId}/filmstrip?start=0&end=4&count=4`, {
      headers: ownAuth,
    });
    assert.equal(followUp.status, 200);
    const body = await followUp.json();
    assert.equal(body.frames.length, 4);

    // 3. Genuine FFmpeg failure on a corrupt proxy file must still fail & log normally
    await writeFile(proxyPath, Buffer.from('not-an-mp4'));
    const corrupt = await fetch(`http://127.0.0.1:${port}/api/videos/${videoId}/filmstrip?start=0&end=3&count=3`, {
      headers: ownAuth,
    });
    assert.equal(corrupt.status, 500);
    assert.ok(loggedErrors.some((line) => /Request failed/i.test(line)));
  } finally {
    console.error = origError;
    await new Promise((resolve) => httpServer.close(resolve));
  }
});
