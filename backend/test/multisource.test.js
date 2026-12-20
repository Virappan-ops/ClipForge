import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import request from 'supertest';
import layouts from '../src/modules/shorts/layouts.json' with { type: 'json' };

const database = 'clipforge_multisource_test_' + randomUUID().replaceAll('-', '');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();

const execute = promisify(execFile);
const { app } = await import('../src/app.js');
const { signAccessToken } = await import('../src/modules/auth/auth.tokens.js');
const { User } = await import('../src/models/user.js');
const { Transcript, Video } = await import('../src/models/media.js');
const { Edit, Short } = await import('../src/models/shorts.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { attemptPath, renderMedia, verifyOutput } = await import('../src/modules/shorts/shorts.media.js');
const { withOrderedVideoLeases } = await import('../src/jobs/videoLease.js');

let workDir;
const createdRenders = [];
let owner, outsider;
let auth, foreignAuth;
let v1Path, v2Path, v3Path, thumbPath;
let v1Doc, v2Doc, v3Doc, foreignDoc;

async function makeSyntheticMp4(dest, { color, width, height, fps, duration, freqHz = null }) {
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `color=c=${color}:s=${width}x${height}:r=${fps}:d=${duration}`,
  ];
  if (freqHz !== null) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=${freqHz}:sample_rate=48000:duration=${duration}`);
  }
  args.push(
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '1',
    ...(freqHz !== null ? ['-c:a', 'aac', '-b:a', '128k'] : ['-an']),
    dest,
  );
  await execute('ffmpeg', args, { timeout: 25000 });
}

async function sampleRgbAt(mp4Path, timeSec) {
  const { stdout } = await execute('ffmpeg', [
    '-v', 'error', '-ss', String(timeSec), '-i', mp4Path,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 15000 });
  assert.ok(stdout.length >= 300, `Decoded frame too small at t=${timeSec}`);
  const cx = Math.floor(stdout.length / 6) * 3;
  return { r: stdout[cx], g: stdout[cx + 1], b: stdout[cx + 2] };
}

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-ms-'));
  await mkdir(mediaRoot, { recursive: true });
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Video.init(), Edit.init(), Short.init()]);
  [owner, outsider] = await User.create([
    { name: 'Owner', email: 'ms_owner@example.test', passwordHash: 'x' },
    { name: 'Other', email: 'ms_other@example.test', passwordHash: 'x' },
  ]);
  auth = { Authorization: 'Bearer ' + await signAccessToken(owner._id) };
  foreignAuth = { Authorization: 'Bearer ' + await signAccessToken(outsider._id) };

  const hash = 'a'.repeat(64);
  const v1Id = new mongoose.Types.ObjectId();
  const v2Id = new mongoose.Types.ObjectId();
  const v3Id = new mongoose.Types.ObjectId();
  v1Path = path.join(mediaRoot, randomUUID() + '.mp4');
  v2Path = path.join(mediaRoot, randomUUID() + '.mp4');
  v3Path = path.join(mediaRoot, randomUUID() + '.mp4');
  const v1Proxy = path.join(mediaRoot, `${v1Id}-${hash.slice(0, 16)}-proxy.mp4`);
  const v1Audio = path.join(mediaRoot, `${v1Id}-${hash.slice(0, 16)}-audio.wav`);
  thumbPath = path.join(mediaRoot, `${v1Id}-${hash.slice(0, 16)}-thumb.jpg`);
  const v2Thumb = path.join(mediaRoot, `${v2Id}-${hash.slice(0, 16)}-thumb.jpg`);

  await Promise.all([
    makeSyntheticMp4(v1Path, { color: 'green', width: 640, height: 360, fps: 30, duration: 2, freqHz: 440 }),
    makeSyntheticMp4(v1Proxy, { color: 'green', width: 640, height: 360, fps: 30, duration: 2, freqHz: 440 }),
    makeSyntheticMp4(v2Path, { color: 'blue', width: 1080, height: 1920, fps: 24, duration: 2, freqHz: 880 }),
    makeSyntheticMp4(v3Path, { color: 'red', width: 480, height: 480, fps: 30, duration: 2, freqHz: null }),
    execute('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2', v1Audio]),
    execute('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=orange:s=160x90:d=0.1', '-frames:v', '1', thumbPath]),
    execute('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=0.1', '-frames:v', '1', v2Thumb]),
  ]);
  createdRenders.push(v1Proxy, v1Audio, v2Thumb);

  [v1Doc, v2Doc, v3Doc, foreignDoc] = await Video.create([
    {
      _id: v1Id, userId: owner._id, title: 'Primary Green 720', sourceType: 'upload', status: 'ready',
      filePath: v1Path, proxyPath: v1Proxy, audioPath: v1Audio, thumbPath,
      meta: { duration: 2, width: 640, height: 360, fps: 30 },
      ingest: { source: { sha256: hash }, proxyHash: hash, audioHash: hash, thumbnailHash: hash },
    },
    {
      _id: v2Id, userId: owner._id, title: 'Secondary Blue 1080', sourceType: 'upload', status: 'ready',
      filePath: v2Path, proxyPath: v2Path, audioPath: v2Path, thumbPath: v2Thumb,
      meta: { duration: 2, width: 1080, height: 1920, fps: 24 },
      ingest: { source: { sha256: hash }, proxyHash: hash, audioHash: hash, thumbnailHash: hash },
    },
    {
      _id: v3Id, userId: owner._id, title: 'Third Red Silent 480', sourceType: 'upload', status: 'ready',
      filePath: v3Path, proxyPath: v3Path, audioPath: v3Path,
      meta: { duration: 2, width: 480, height: 480, fps: 30 },
      ingest: { source: { sha256: hash }, proxyHash: hash, audioHash: hash, thumbnailHash: hash },
    },
    {
      userId: outsider._id, title: 'Foreign Video', sourceType: 'upload', status: 'ready',
      filePath: v2Path, meta: { duration: 2 },
    },
  ]);

  await Transcript.create({
    userId: owner._id,
    videoId: v1Doc._id,
    words: [
      { key: '0:0', w: 'PrimaryOnly', s: 0.2, e: 0.9 },
      { key: '1:0', w: 'MustNotLeak', s: 2.2, e: 3.0 },
    ],
  });
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    for (const p of [v1Path, v2Path, v3Path, thumbPath, ...createdRenders]) {
      if (p) await rm(p, { recursive: true, force: true });
    }
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
});

test('multi-source draft saving, ownership isolation, thumbnail streaming, and reference deletion protection', async () => {
  // Thumbnail owner access + outsider rejection
  const okThumb = await request(app).get(`/api/videos/${v1Doc._id}/thumbnail`).set(auth);
  assert.equal(okThumb.status, 200);
  const badThumb = await request(app).get(`/api/videos/${v1Doc._id}/thumbnail`).set(foreignAuth);
  assert.equal(badThumb.status, 404);

  // Create manual draft anchored on v1
  const created = await request(app).post(`/api/videos/${v1Doc._id}/manual-draft`).set(auth).send({});
  assert.equal(created.status, 200);
  const editId = created.body.short.editId;
  const loadedEdit = await request(app).get(`/api/edits/${editId}`).set(auth);
  assert.equal(loadedEdit.status, 200);
  const { edl: initEdl, version: revision } = loadedEdit.body;

  // Adding foreign user's video must fail
  const foreignSave = await request(app).put('/api/edits/' + editId).set(auth)
    .set('If-Match', `"${revision}"`)
    .send({
      edl: {
        ...initEdl,
        assets: [
          ...initEdl.assets,
          { id: 'vid_foreign', kind: 'video', path: 'video:' + foreignDoc._id, duration: 2 },
        ],
      },
    });
  assert.ok(foreignSave.status >= 400 && foreignSave.status < 500);

  // Save valid 3-source sequential EDL
  const multiEdl = {
    ...initEdl,
    duration: 5.5,
    resolution: [720, 1280],
    fps: 30,
    export: { format: 'mp4', width: 720, height: 1280, fps: 30, bitrate: null },
    layout: {
      preset: 'gameplay_full',
      regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 1280] })),
    },
    assets: [
      initEdl.assets[0],
      { id: 'vid2', kind: 'video', path: 'video:' + v2Doc._id, duration: 2 },
      { id: 'vid3', kind: 'video', path: 'video:' + v3Doc._id, duration: 2 },
    ],
    tracks: [
      {
        id: initEdl.tracks[0].id,
        type: 'video',
        items: [
          { id: 'c1', assetId: initEdl.assets[0].id, start: 0, duration: 1.5, in: 0, out: 1.5, speed: 1 },
          {
            id: 'c2',
            assetId: 'vid2',
            start: 1.5,
            duration: 2.0,
            in: 0,
            out: 2.0,
            speed: 1,
            color: { preset: 'warm', intensity: 60 },
          },
          { id: 'c3', assetId: 'vid3', start: 3.5, duration: 2.0, in: 0, out: 2.0, speed: 1 },
        ],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
  };

  const saved = await request(app).put('/api/edits/' + editId).set(auth)
    .set('If-Match', `"${revision}"`)
    .send({ edl: multiEdl });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));

  // Check usage & includeUsage=1
  const usageRes = await request(app).get(`/api/videos/${v2Doc._id}/usage`).set(auth);
  assert.equal(usageRes.status, 200);
  assert.equal(usageRes.body.usage.length, 1);
  assert.equal(usageRes.body.canDelete, false);

  const listUsage = await request(app).get('/api/videos?includeUsage=1').set(auth);
  assert.equal(listUsage.status, 200);
  const v2Listed = listUsage.body.videos.find(v => String(v._id) === String(v2Doc._id));
  assert.equal(v2Listed?.usage?.length, 1);
  assert.equal(v2Listed?.canDelete, false);

  // Reference protection: deleting secondary v2 or v3 while referenced by Edit returns 409 VIDEO_IN_USE
  const delBlocked = await request(app).delete(`/api/videos/${v2Doc._id}`).set(auth);
  assert.equal(delBlocked.status, 409);
  assert.equal(delBlocked.body.error?.code, 'VIDEO_IN_USE');

  // Unlink v3 cleanly, verify v3 deletion succeeds while v2 stays blocked
  const withoutV3 = {
    ...saved.body.edl,
    duration: 3.5,
    assets: saved.body.edl.assets.filter(a => a.id !== 'vid3'),
    tracks: saved.body.edl.tracks.map(t => t.type === 'video' ? { ...t, items: t.items.slice(0, 2) } : t),
  };
  const savedNoV3 = await request(app).put('/api/edits/' + editId).set(auth)
    .set('If-Match', `"${saved.body.version}"`)
    .send({ edl: withoutV3 });
  assert.equal(savedNoV3.status, 200);

  // Note: copy v3Path to a separate disposable v4Path inside test 1 or keep v3 intact for renderMedia test 2:
  // Actually skip deleting v3 here since test 2 renders v3Path; instead verify deleting an unreferenced v4 disposable video works!
  const v4Path = path.join(mediaRoot, randomUUID() + '.mp4');
  await makeSyntheticMp4(v4Path, { color: 'yellow', width: 320, height: 320, fps: 30, duration: 1, freqHz: null });
  const v4Doc = await Video.create({
    userId: owner._id, title: 'Disposable V4', sourceType: 'upload', status: 'ready',
    filePath: v4Path, meta: { duration: 1 },
  });
  await request(app).delete(`/api/videos/${v4Doc._id}`).set(auth).expect(204);
  await request(app).delete(`/api/videos/${v2Doc._id}`).set(auth).expect(409);

  // Ordered video lease smoke test (canonical deduplicated order)
  const leaseRes = await withOrderedVideoLeases(owner._id, [String(v2Doc._id), String(v1Doc._id), String(v2Doc._id)], 'render', async () => 'ok');
  assert.equal(leaseRes, 'ok');

  // Clean up Short/Edit references so after() or re-test runs cleanly, and test re-link
  await Short.deleteOne({ _id: editId });
  await Edit.deleteOne({ _id: editId });
});

test('renderMedia exports mixed-resolution/FPS + silent multi-source EDL into valid decoded MP4', async () => {
  const shortId = new mongoose.Types.ObjectId();
  const rendersRoot = path.resolve(mediaRoot, '..', 'renders');
  const userRenderDir = path.join(rendersRoot, String(owner._id), String(shortId));
  await mkdir(userRenderDir, { recursive: true });
  createdRenders.push(path.join(rendersRoot, String(owner._id)));
  const dest = await attemptPath({ userId: owner._id, _id: shortId }, randomUUID(), {
    root: rendersRoot,
  });
  const edl = {
    version: 1,
    id: 'ms_render_1',
    fps: 30,
    resolution: [720, 1280],
    duration: 4.1,
    assets: [
      { id: 'src1', kind: 'video', path: 'video:' + v1Doc._id, duration: 2 },
      { id: 'src2', kind: 'video', path: 'video:' + v2Doc._id, duration: 2 },
      { id: 'src3', kind: 'video', path: 'video:' + v3Doc._id, duration: 2 },
    ],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [
          { id: 'c1', assetId: 'src1', start: 0, duration: 1.5, in: 0, out: 1.5, speed: 1 },
          {
            id: 'c2',
            assetId: 'src2',
            start: 1.1,
            duration: 1.5,
            in: 0,
            out: 1.5,
            speed: 1,
            transition: { type: 'cross_dissolve', duration: 0.4, easing: 'easeInOut' },
          },
          { id: 'c3', assetId: 'src3', start: 2.6, duration: 1.5, in: 0, out: 1.5, speed: 1 },
        ],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: {
      preset: 'gameplay_full',
      regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 1280] })),
    },
    export: { format: 'mp4', width: 720, height: 1280, fps: 30, bitrate: null },
  };

  await renderMedia(v1Doc, edl, dest, undefined, {
    extraVideoSources: new Map([
      ['src2', { filePath: v2Path }],
      ['src3', { filePath: v3Path }],
    ]),
  });

  const { stdout } = await execute('ffprobe', [
    '-v', 'error', '-show_format', '-show_streams', '-of', 'json', dest,
  ]);
  verifyOutput(JSON.parse(stdout), 4.1, [720, 1280], 30);

  // Verify decoded colors from all 3 distinct sources at their respective timeline segments
  const p1 = await sampleRgbAt(dest, 0.4);
  const p2 = await sampleRgbAt(dest, 1.9);
  const p3 = await sampleRgbAt(dest, 3.4);
  assert.ok(p1.g > p1.r + 40 && p1.g > p1.b + 40, `Expected green v1 at 0.4s, got ${JSON.stringify(p1)}`);
  assert.ok(p2.b > p2.r + 40 && p2.b > p2.g + 40, `Expected blue v2 at 1.9s, got ${JSON.stringify(p2)}`);
  assert.ok(p3.r > p3.g + 40 && p3.r > p3.b + 40, `Expected red silent v3 at 3.4s, got ${JSON.stringify(p3)}`);
});


test('real BullMQ three-source export cancels, re-exports, downloads and re-edits', async () => {
  const { startRenderWorker } = await import('../src/jobs/renderWorker.js');
  const { createEffectItem } = await import('../../shared/edl/effects.mjs');
  const { readFile, copyFile } = await import('node:fs/promises');
  for (const video of [v1Doc, v2Doc, v3Doc]) {
    const proxyPath = path.resolve(mediaRoot, `${video._id}-${video.ingest.proxyHash.slice(0, 16)}-proxy.mp4`);
    await copyFile(video.filePath, proxyPath);
    createdRenders.push(proxyPath);
    await Video.updateOne({ _id: video._id, userId: owner._id }, { $set: { proxyPath } });
  }
  const { VideoLease } = await import('../src/models/media.js');
  // This test can run alone; its setup creates only disposable owners and synthetic files.
  const made = await request(app).post(`/api/videos/${v1Doc._id}/manual-draft`).set(auth).send({}).expect(200);
  const { editId, id: shortId } = made.body.short;
  const loaded = (await request(app).get(`/api/edits/${editId}`).set(auth).expect(200)).body;
  const edl = {
    version: 1,
    id: 'ms_render_1',
    fps: 30,
    resolution: [720, 1280],
    duration: 4.1,
    assets: [
      { id: 'src1', kind: 'video', path: 'video:' + v1Doc._id, duration: 2 },
      { id: 'src2', kind: 'video', path: 'video:' + v2Doc._id, duration: 2 },
      { id: 'src3', kind: 'video', path: 'video:' + v3Doc._id, duration: 2 },
    ],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [
          { id: 'c1', assetId: 'src1', start: 0, duration: 1.5, in: 0, out: 1.5, speed: 1 },
          {
            id: 'c2',
            assetId: 'src2',
            start: 1.1,
            duration: 1.5,
            in: 0,
            out: 1.5,
            speed: 1,
            transition: { type: 'cross_dissolve', duration: 0.4, easing: 'easeInOut' },
          },
          { id: 'c3', assetId: 'src3', start: 2.6, duration: 1.5, in: 0, out: 1.5, speed: 1 },
        ],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: {
      preset: 'gameplay_full',
      regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 1280] })),
    },
    export: { format: 'mp4', width: 720, height: 1280, fps: 30, bitrate: null },
  };
  edl.id = loaded.edl.id;
  edl.assets[0] = loaded.edl.assets[0];
  edl.tracks[0].items[0].assetId = loaded.edl.assets[0].id;
  edl.tracks.push({ id: 'fx', type: 'effect', items: [
    createEffectItem('vibration_flash', { id: 'flash', start: 0.1, duration: 0.4 }),
  ] }, { id: 'fx2', type: 'effect', items: [
    createEffectItem('halo_blur', { id: 'halo', start: 0.1, duration: 0.4 }),
  ] });
  const saved = (await request(app).put(`/api/edits/${editId}`).set(auth)
    .set('If-Match', `"${loaded.version}"`).send({ edl }).expect(res => assert.equal(res.status, 200, JSON.stringify(res.body)))).body;
  assert.deepEqual((await request(app).get(`/api/edits/${editId}`).set(auth).expect(200)).body.edl, saved.edl);
  await request(app).get(`/api/videos/${v2Doc._id}/stream`).set(auth).set('Range', 'bytes=0-63').expect(206);
  await request(app).delete(`/api/videos/${v2Doc._id}`).set(auth).expect(409);
  const closeWorker = await startRenderWorker();
  const poll = async predicate => {
    for (let i = 0; i < 600; i++) {
      const row = await Short.findOne({ _id: shortId, userId: owner._id }).lean();
      if (predicate(row)) return row;
      if (row.attempt > 1 && row.renderError) throw Error(row.renderError);
      await new Promise(r => setTimeout(r, 100));
    }
    throw Error('Worker acceptance timed out');
  };
  try {
    const started = (await request(app).post(`/api/edits/${editId}/render`).set(auth)
      .set('If-Match', `"${saved.version}"`).send({}).expect(res => assert.equal(res.status, 202, JSON.stringify(res.body)))).body;
    const active = await poll(row => row.renderLeaseBindings?.length === 3);
    assert.equal(active.renderLeaseBindings.length, 3);
    assert.equal(await VideoLease.countDocuments({ userId: owner._id }), 3);
    await request(app).post(`/api/edits/${editId}/render/cancel`).set(auth)
      .set('If-Match', `"${started.delivery}"`).send({}).expect(res => assert.ok([200, 202].includes(res.status)));
    const cancelled = await poll(row => row.status === 'draft');
    assert.equal(cancelled.lastRenderOutcome, 'cancelled');
    assert.equal(cancelled.renderLeaseBindings, undefined);
    await request(app).post(`/api/edits/${editId}/render`).set(auth)
      .set('If-Match', `"${saved.version}"`).send({}).expect(202);
    const ready = await poll(row => row.status === 'ready');
    createdRenders.push(path.dirname(path.dirname(ready.renderPath)));
    assert.equal(ready.renderLeaseBindings, undefined);
    const downloaded = await request(app).get(`/api/shorts/${shortId}/file`).set(auth).expect(200);
    assert.deepEqual(downloaded.body, await readFile(ready.renderPath));
    const { stdout } = await execute('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', ready.renderPath]);
    verifyOutput(JSON.parse(stdout), 4.1, [720, 1280], 30);
    const samples = await Promise.all([0.8, 1.9, 3.4].map(t => sampleRgbAt(ready.renderPath, t)));
    assert.ok(samples[0].g > samples[0].r + 40);
    assert.ok(samples[1].b > samples[1].r + 40);
    assert.ok(samples[2].r > samples[2].g + 40);
    const reopened = (await request(app).post(`/api/edits/${editId}/re-edit`).set(auth).send({}).expect(201)).body;
    const restored = (await request(app).get(`/api/edits/${reopened.editId}`).set(auth).expect(200)).body;
    assert.deepEqual(restored.edl.assets, saved.edl.assets);
    assert.deepEqual(restored.edl.tracks, saved.edl.tracks);
    console.log('REAL WORKER EVIDENCE', JSON.stringify({ samples, streams: JSON.parse(stdout).streams.map(s => ({ type: s.codec_type, duration: s.duration, codec: s.codec_name })), downloadBytes: downloaded.body.length }));
  } finally { await closeWorker(); }
});
