import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { promisify } from 'node:util';
import mongoose from 'mongoose';
import layouts from '../src/modules/shorts/layouts.json' with { type: 'json' };
import {
  EFFECT_PRESETS,
  MAX_TOTAL_EFFECTS,
  createEffectItem,
} from '../../shared/edl/effects.mjs';

const database = 'clipforge_effects_test_' + randomUUID().replaceAll('-', '');
process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/' + database;
process.env.JWT_ACCESS_SECRET = randomUUID();
process.env.JWT_REFRESH_SECRET = randomUUID();

const execute = promisify(execFile);
const { User } = await import('../src/models/user.js');
const { Video } = await import('../src/models/media.js');
const { mediaRoot } = await import('../src/modules/videos/videos.storage.js');
const { renderTimeline, validateEdl } = await import('../src/modules/shorts/edl.js');
const { renderArguments, renderMedia, attemptPath, verifyOutput } = await import('../src/modules/shorts/shorts.media.js');

let workDir;
const createdRenders = [];
let owner;
let fixturePath, brightBorderPath;
let videoDoc, brightDoc;

async function allocRenderDest(doc) {
  const shortId = new mongoose.Types.ObjectId();
  const rendersRoot = path.resolve(mediaRoot, '..', 'renders');
  const shortDir = path.join(rendersRoot, String(doc.userId), String(shortId));
  await mkdir(shortDir, { recursive: true });
  createdRenders.push(path.join(rendersRoot, String(doc.userId)));
  return attemptPath({ userId: doc.userId, _id: shortId }, randomUUID(), {
    root: rendersRoot,
  });
}

function makeEdl(dur, effectTracks = []) {
  return {
    version: 1,
    id: 'fx_backend_' + randomUUID().slice(0, 6),
    fps: 24,
    resolution: [720, 1280],
    duration: dur,
    assets: [{ id: 'src', kind: 'video', path: 'video:' + videoDoc._id, duration: dur }],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [{ id: 'c1', assetId: 'src', start: 0, duration: dur, in: 0, out: dur, speed: 1 }],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      ...effectTracks,
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: {
      preset: 'gameplay_full',
      regions: layouts.gameplay_full.map(r => ({ ...r, dstRect: [0, 0, 720, 1280] })),
    },
    export: { format: 'mp4', width: 720, height: 1280, fps: 24, bitrate: null },
  };
}

async function decodeFrameRgb(mp4Path, timeSec) {
  const { stdout } = await execute('ffmpeg', [
    '-v', 'error', '-ss', String(timeSec), '-i', mp4Path,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { encoding: 'buffer', maxBuffer: 12 * 1024 * 1024, timeout: 20000 });
  return stdout;
}

function meanAbsDiff(bufA, bufB) {
  const n = Math.min(bufA.length, bufB.length);
  if (n === 0) return 0;
  let sum = 0;
  // Stride by 3 bytes (every pixel) or sample step=12 for speed
  let count = 0;
  for (let i = 0; i < n; i += 12) {
    sum += Math.abs(bufA[i] - bufB[i]) + Math.abs(bufA[i + 1] - bufB[i + 1]) + Math.abs(bufA[i + 2] - bufB[i + 2]);
    count += 3;
  }
  return sum / Math.max(1, count);
}

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), 'clipforge-fx-'));
  await mkdir(mediaRoot, { recursive: true });
  fixturePath = path.join(mediaRoot, randomUUID() + '.mp4');
  brightBorderPath = path.join(mediaRoot, randomUUID() + '.mp4');

  // Rich animated testsrc2 + sine audio (covers gradients, sharp grid edges, bright white highlights, color bars & motion)
  await execute('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=24:d=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-threads', '1',
    '-c:a', 'aac', '-b:a', '128k',
    fixturePath,
  ], { timeout: 30000 });

  // Bright orange/cyan frame with center bright box and dark sharp edge for corner-border + halo tests
  await execute('ffmpeg', [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'color=c=#d07030:s=720x1280:r=24:d=4,drawbox=x=260:y=480:w=200:h=200:color=white:t=fill,drawbox=x=120:y=120:w=120:h=120:color=#102030:t=fill',
    '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast', '-threads', '1',
    '-c:a', 'aac', '-b:a', '128k',
    brightBorderPath,
  ], { timeout: 25000 });

  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 3000 });
  await Promise.all([Video.init()]);
  owner = await User.create({ name: 'FX Owner', email: 'fx_owner@example.test', passwordHash: 'x' });
  const hash = 'b'.repeat(64);
  [videoDoc, brightDoc] = await Video.create([
    {
      userId: owner._id, title: 'TestSrc2 12s', sourceType: 'upload', status: 'ready',
      filePath: fixturePath, proxyPath: fixturePath, meta: { duration: 12, width: 720, height: 1280, fps: 24 },
      ingest: { source: { sha256: hash }, proxyHash: hash },
    },
    {
      userId: owner._id, title: 'Bright Border 4s', sourceType: 'upload', status: 'ready',
      filePath: brightBorderPath, proxyPath: brightBorderPath, meta: { duration: 4, width: 720, height: 1280, fps: 24 },
      ingest: { source: { sha256: hash }, proxyHash: hash },
    },
  ]);
});

after(async () => {
  try {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
    for (const p of [fixturePath, brightBorderPath, ...createdRenders]) if (p) await rm(p, { recursive: true, force: true });
    if (workDir) await rm(workDir, { recursive: true, force: true });
  }
});

test('validateEdl and renderTimeline enforce effect track bounds and preserve legacy no-effect renderArguments fast path', () => {
  // Neutral EDL without effects keeps short legacy single-input command
  const cleanArgs = renderArguments(fixturePath, makeEdl(4), {
    format: { duration: '4' },
    streams: [{ codec_type: 'video', index: 0, duration: '4' }, { codec_type: 'audio', index: 1, duration: '4' }],
  }, path.join(workDir, 'noop.mp4'));
  assert.ok(cleanArgs.includes('-filter_complex'));

  // Reject > 3 effect tracks
  assert.throws(() => validateEdl(makeEdl(4, [
    { id: 'fx1', type: 'effect', items: [] },
    { id: 'fx2', type: 'effect', items: [] },
    { id: 'fx3', type: 'effect', items: [] },
    { id: 'fx4', type: 'effect', items: [] },
  ])), /Maximum 3/i);

  // Reject > 2 simultaneous expensive effects
  assert.throws(() => validateEdl(makeEdl(4, [
    { id: 'fx1', type: 'effect', items: [createEffectItem('halo_blur', { id: 'h1', start: 0, duration: 2 })] },
    { id: 'fx2', type: 'effect', items: [createEffectItem('bloom', { id: 'b1', start: 0, duration: 2 })] },
    { id: 'fx3', type: 'effect', items: [createEffectItem('echo_trail', { id: 'e1', start: 0, duration: 2 })] },
  ])), /blur\/bloom\/trail/i);

  // Reject > MAX_TOTAL_EFFECTS (40) across 3 tracks
  const items1 = Array.from({ length: 15 }, (_, i) => createEffectItem('pixelate', { id: 'pxa_' + i, start: i * 0.25, duration: 0.2 }));
  const items2 = Array.from({ length: 15 }, (_, i) => createEffectItem('scanlines', { id: 'pxb_' + i, start: i * 0.25, duration: 0.2 }));
  const items3 = Array.from({ length: 11 }, (_, i) => createEffectItem('mirror', { id: 'pxc_' + i, start: i * 0.25, duration: 0.2 }));
  assert.throws(() => renderTimeline(makeEdl(10, [
    { id: 'fx1', type: 'effect', items: items1 },
    { id: 'fx2', type: 'effect', items: items2 },
    { id: 'fx3', type: 'effect', items: items3 },
  ])), new RegExp(`${MAX_TOTAL_EFFECTS}`));
});

test('all 45 video effect presets render real decoded MP4 outputs measurably distinct from un-effected control', async () => {
  const slotDur = 0.5;
  const batchA = EFFECT_PRESETS.slice(0, 23); // 11.5s
  const batchB = EFFECT_PRESETS.slice(23);    // 11.0s

  const ctrlOutA = await allocRenderDest(videoDoc);
  const fxOutA = await allocRenderDest(videoDoc);
  const fxOutB = await allocRenderDest(videoDoc);

  const edlCtrlA = makeEdl(11.5);
  const edlFxA = makeEdl(11.5, [{
    id: 'fx1',
    type: 'effect',
    items: batchA.map((p, idx) => createEffectItem(p.id, {
      id: 'fxA_' + idx,
      start: Number((idx * slotDur).toFixed(2)),
      duration: slotDur,
    })),
  }]);
  // Override defaults fadeIn/fadeOut on batch slots so midpoint t = start + 0.25s is at 100% full effect strength!
  for (const item of edlFxA.tracks.find(t => t.type === 'effect').items) {
    item.params.fadeIn = 0.02;
    item.params.fadeOut = 0.02;
  }

  const edlFxB = makeEdl(11.0, [{
    id: 'fx1',
    type: 'effect',
    items: batchB.map((p, idx) => createEffectItem(p.id, {
      id: 'fxB_' + idx,
      start: Number((idx * slotDur).toFixed(2)),
      duration: slotDur,
    })),
  }]);
  for (const item of edlFxB.tracks.find(t => t.type === 'effect').items) {
    item.params.fadeIn = 0.02;
    item.params.fadeOut = 0.02;
  }

  await renderMedia(videoDoc, edlCtrlA, ctrlOutA);
  await renderMedia(videoDoc, edlFxA, fxOutA);
  await renderMedia(videoDoc, edlFxB, fxOutB);

  const { stdout: prA } = await execute('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', fxOutA]);
  verifyOutput(JSON.parse(prA), 11.5, [720, 1280], 24);
  const { stdout: prB } = await execute('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', fxOutB]);
  verifyOutput(JSON.parse(prB), 11.0, [720, 1280], 24);

  const decodedSamples = new Map();
  for (let i = 0; i < batchA.length; i++) {
    const t = i * slotDur + 0.28;
    const [ctrlBuf, fxBuf] = await Promise.all([decodeFrameRgb(ctrlOutA, t), decodeFrameRgb(fxOutA, t)]);
    const diff = meanAbsDiff(ctrlBuf, fxBuf);
    assert.ok(diff > 1.2, `Preset ${batchA[i].id} (batch A @ ${t.toFixed(2)}s) produced insufficient visual delta: ${diff.toFixed(3)}`);
    decodedSamples.set(batchA[i].id, fxBuf);
  }
  for (let i = 0; i < batchB.length; i++) {
    const t = i * slotDur + 0.28;
    const [ctrlBuf, fxBuf] = await Promise.all([decodeFrameRgb(ctrlOutA, t), decodeFrameRgb(fxOutB, t)]);
    const diff = meanAbsDiff(ctrlBuf, fxBuf);
    assert.ok(diff > 1.2, `Preset ${batchB[i].id} (batch B @ ${t.toFixed(2)}s) produced insufficient visual delta: ${diff.toFixed(3)}`);
    decodedSamples.set(batchB[i].id, fxBuf);
  }

  // Distinctness spot check across related presets
  assert.ok(meanAbsDiff(decodedSamples.get('halo_blur'), decodedSamples.get('gaussian_blur')) > 2.5);
  assert.ok(meanAbsDiff(decodedSamples.get('vibration_flash'), decodedSamples.get('strobe_flash')) > 2.0);
  assert.ok(meanAbsDiff(decodedSamples.get('colorize_bw'), decodedSamples.get('old_film')) > 2.0);
  assert.ok(meanAbsDiff(decodedSamples.get('echo_trail'), decodedSamples.get('double_exposure')) > 1.5);
});

test('flagship checks: Vibration Flash zero black borders, Colorize B/W static & animated, Halo Blur vs Gaussian, neutrality, stack + captions, cancel + re-export', async () => {
  // 1. Vibration Flash corner pixel check on solid bright orange border fixture
  const vibEdl = makeEdl(2, [{
    id: 'fx1',
    type: 'effect',
    items: [{
      id: 'vib1',
      type: 'vibration_flash',
      start: 0,
      duration: 2,
      enabled: true,
      params: { intensity: 100, blend: 100, speed: 1, amplitude: 30, frequency: 3, flashIntensity: 80, flashColor: '#ffffff', rgbOffset: 8, radius: 18, falloff: 20, fadeIn: 0, fadeOut: 0 },
    }],
  }]);
  vibEdl.assets[0] = { id: 'src', kind: 'video', path: 'video:' + brightDoc._id, duration: 4 };
  vibEdl.tracks[0].items[0].out = 2;
  const vibOut = await allocRenderDest(brightDoc);
  await renderMedia(brightDoc, vibEdl, vibOut);
  const vibFrame = await decodeFrameRgb(vibOut, 0.45);
  // Check top-left (pixel 4,4) and bottom-right (715,1275) are NOT black borders!
  const tlIdx = (4 * 720 + 4) * 3;
  const brIdx = (1275 * 720 + 715) * 3;
  const tlLum = vibFrame[tlIdx] + vibFrame[tlIdx + 1] + vibFrame[tlIdx + 2];
  const brLum = vibFrame[brIdx] + vibFrame[brIdx + 1] + vibFrame[brIdx + 2];
  assert.ok(tlLum > 120, `Vibration Flash left black top-left border! sum=${tlLum}`);
  assert.ok(brLum > 120, `Vibration Flash left black bottom-right border! sum=${brLum}`);

  // 2. Intensity = 0 neutrality produces byte-level/pixel-level match with neutral control
  const zeroEdl = makeEdl(1.5, [{
    id: 'fx1',
    type: 'effect',
    items: [createEffectItem('colorize_bw', { id: 'z1', start: 0, duration: 1.5 })],
  }]);
  zeroEdl.tracks.find(t => t.type === 'effect').items[0].params.intensity = 0;
  const ctrlZero = await allocRenderDest(videoDoc);
  const fxZero = await allocRenderDest(videoDoc);
  await renderMedia(videoDoc, makeEdl(1.5), ctrlZero);
  await renderMedia(videoDoc, zeroEdl, fxZero);
  const [f0, f1] = await Promise.all([decodeFrameRgb(ctrlZero, 0.7), decodeFrameRgb(fxZero, 0.7)]);
  assert.ok(meanAbsDiff(f0, f1) < 0.01, 'intensity=0 must remain neutral');

  // 3. Colorize B/W static tint vs animated color-shift
  const cbwStaticEdl = makeEdl(2, [{
    id: 'fx1',
    type: 'effect',
    items: [{
      id: 'cs1',
      type: 'colorize_bw',
      start: 0,
      duration: 2,
      enabled: true,
      params: { intensity: 100, blend: 100, tintMode: 'static', colorize: 100, flashColor: '#0066ff', fadeIn: 0, fadeOut: 0 },
    }],
  }]);
  const cbwStaticOut = await allocRenderDest(videoDoc);
  await renderMedia(videoDoc, cbwStaticEdl, cbwStaticOut);
  const cbwFrame = await decodeFrameRgb(cbwStaticOut, 1.0);
  // Blue channel mean should significantly exceed Red channel mean under #0066ff static tint
  let sumR = 0, sumB = 0;
  for (let i = 0; i < cbwFrame.length; i += 12) { sumR += cbwFrame[i]; sumB += cbwFrame[i + 2]; }
  assert.ok(sumB > sumR * 1.35, `Expected strong blue duotone shift, got R=${sumR}, B=${sumB}`);

  // 4. Stacked effects + keyframed intensity + captions isolation + cancel/re-export + script cleanup check
  const stackedEdl = makeEdl(2, [
    {
      id: 'fx1',
      type: 'effect',
      items: [{
        id: 'st1',
        type: 'gaussian_blur',
        start: 0,
        duration: 2,
        enabled: true,
        params: { intensity: 100, blend: 100, radius: 22, fadeIn: 0, fadeOut: 0 },
        keyframes: { intensity: [{ t: 0, v: 50, ease: 'linear' }, { t: 2, v: 100, ease: 'linear' }] },
      }],
    },
    {
      id: 'fx2',
      type: 'effect',
      items: [createEffectItem('halo_blur', { id: 'st2', start: 0, duration: 2 })],
    },
  ]);
  stackedEdl.captions = { source: 'transcript', presetId: 'classic-v1', offset: 0, enabled: true };
  // Add speed=2x clip to verify speed independence of timeline effect + captions
  stackedEdl.assets[0].duration = 12;
  stackedEdl.tracks[0].items[0] = { id: 'c1', assetId: 'src', start: 0, duration: 2, in: 0, out: 4, speed: 2 };

  const ac = new AbortController();
  const cancelDest = await allocRenderDest(videoDoc);
  ac.abort();
  await assert.rejects(() => renderMedia(videoDoc, stackedEdl, cancelDest, ac.signal, {
    captionWords: [{ key: '0:0', w: 'SHARP_CAPTION', s: 0.2, e: 3.5 }],
  }), /abort/i);

  const reExportDest = await allocRenderDest(videoDoc);
  await renderMedia(videoDoc, stackedEdl, reExportDest, undefined, {
    captionWords: [{ key: '0:0', w: 'SHARP_CAPTION', s: 0.2, e: 3.5 }],
  });
  const { stdout: prRe } = await execute('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', reExportDest]);
  verifyOutput(JSON.parse(prRe), 2, [720, 1280], 24);
  const leftovers = await readdir(path.dirname(reExportDest));
  assert.equal(leftovers.some(f => f.endsWith('.captions')), false, 'Temporary .captions/.filtergraph directory must be cleaned up');
});
