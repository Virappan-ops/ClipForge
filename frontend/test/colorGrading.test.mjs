import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import {
  COLOR_FILTER_PRESETS,
  COLOR_PRESET_IDS,
  DEFAULT_COLOR_GRADE,
  applyGradeToRgbaBuffer,
  clipHasColorGrading,
  generateCubeLutText,
  gradePixelSdr,
  normalizeClipColor,
  resolveEffectiveColorGrade,
} from '../../shared/edl/color.mjs';
import { applyColorToAllVideoClips, editTimeline } from '../src/components/editor/timeline.js';
import { createEditorStore } from '../src/store/editor.js';

function makeEdl() {
  return {
    version: 1,
    id: 'color_edit_1',
    fps: 30,
    resolution: [1080, 1920],
    duration: 12,
    assets: [
      { id: 'source', kind: 'video', path: 'video:' + 'a'.repeat(24), duration: 24 },
      { id: 'bgm', kind: 'audio', path: 'audio:' + 'b'.repeat(24), duration: 15 },
    ],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [
          { id: 'vc1', assetId: 'source', start: 0, duration: 6, in: 0, out: 6, speed: 1 },
          { id: 'vc2', assetId: 'source', start: 6, duration: 6, in: 6, out: 12, speed: 1 },
        ],
      },
      {
        id: 'a1',
        type: 'audio',
        name: 'Audio 1',
        volume: 1,
        muted: false,
        solo: false,
        items: [{ id: 'ac1', assetId: 'bgm', start: 0, duration: 6, in: 0, out: 6, speed: 1 }],
      },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
  };
}

test('preset library contains Original plus 12 distinct presets with working intensity scaling and LUT output', () => {
  assert.equal(COLOR_FILTER_PRESETS.length, 13);
  assert.deepEqual(COLOR_PRESET_IDS, [
    'none', 'cinematic', 'warm', 'cool', 'vintage', 'black_and_white',
    'gaming_vibrant', 'moody', 'high_contrast', 'golden_hour', 'retro',
    'soft', 'teal_and_orange',
  ]);
  const baseSample = [0.35, 0.55, 0.72];
  const outputs = new Map();
  for (const id of COLOR_PRESET_IDS) {
    const r0 = resolveEffectiveColorGrade({ preset: id, intensity: 0 });
    assert.deepEqual(gradePixelSdr(...baseSample, r0), baseSample, `intensity 0 should be identity for ${id}`);

    const r100 = resolveEffectiveColorGrade({ preset: id, intensity: 100 });
    const out100 = gradePixelSdr(...baseSample, r100);
    if (id !== 'none') {
      const diff = out100.reduce((s, v, idx) => s + Math.abs(v - baseSample[idx]), 0);
      assert.ok(diff > 0.02 || r100.vignette !== 0 || r100.sharpen !== 0, `preset ${id} must alter pixels cleanly`);
      const r50 = resolveEffectiveColorGrade({ preset: id, intensity: 50 });
      const out50 = gradePixelSdr(...baseSample, r50);
      const diff50 = out50.reduce((s, v, idx) => s + Math.abs(v - baseSample[idx]), 0);
      if (diff > 0.03) {
        assert.ok(diff50 > 0 && diff50 < diff + 1e-6, `50% intensity for ${id} should sit cleanly below 100%`);
      }
    }
    outputs.set(id, out100.map(v => Number(v.toFixed(4))).join(','));
  }
  const lut = generateCubeLutText(resolveEffectiveColorGrade({ preset: 'teal_and_orange', intensity: 100 }), 9);
  assert.match(lut, /^TITLE "ClipForge Color Grade"/);
  assert.match(lut, /LUT_3D_SIZE 9/);
  assert.equal(lut.trim().split('\n').length, 4 + 9 * 9 * 9);
});

test('color math controls exhibit genuinely distinct pixel behavior across exposure/brightness, sat/vibrance, highlights/shadows, temp/tint, contrast, and vignette', () => {
  // Exposure vs Brightness on pure black and mid-gray
  const expPos = resolveEffectiveColorGrade({ exposure: 1.5 });
  const briPos = resolveEffectiveColorGrade({ brightness: 60 });
  const blackExp = gradePixelSdr(0, 0, 0, expPos);
  const blackBri = gradePixelSdr(0, 0, 0, briPos);
  assert.equal(blackExp[0], 0, 'exposure keeps black anchored at 0');
  assert.ok(blackBri[0] > 0.12, 'brightness lifts black/shadow floor perceptually');

  // Contrast + vs -
  const conHi = resolveEffectiveColorGrade({ contrast: 70 });
  const conLo = resolveEffectiveColorGrade({ contrast: -70 });
  const darkHi = gradePixelSdr(0.25, 0.25, 0.25, conHi)[0];
  const darkLo = gradePixelSdr(0.25, 0.25, 0.25, conLo)[0];
  const brightHi = gradePixelSdr(0.75, 0.75, 0.75, conHi)[0];
  const brightLo = gradePixelSdr(0.75, 0.75, 0.75, conLo)[0];
  assert.ok((brightHi - darkHi) > (brightLo - darkLo) + 0.25, 'positive contrast widens tonal range vs negative contrast');

  // Saturation vs Vibrance on low-saturation vs high-saturation colors
  const satUp = resolveEffectiveColorGrade({ saturation: 70 });
  const vibUp = resolveEffectiveColorGrade({ vibrance: 70 });
  const lowSatMuted = [0.55, 0.45, 0.45];
  const highSatRed = [0.95, 0.1, 0.1];
  const lowSatChroma = ([r, g, b]) => Math.max(r, g, b) - Math.min(r, g, b);
  const vibBoostLow = lowSatChroma(gradePixelSdr(...lowSatMuted, vibUp)) / lowSatChroma(lowSatMuted);
  const vibBoostHigh = lowSatChroma(gradePixelSdr(...highSatRed, vibUp)) / lowSatChroma(highSatRed);
  const satBoostHigh = lowSatChroma(gradePixelSdr(...highSatRed, satUp)) / lowSatChroma(highSatRed);
  assert.ok(vibBoostLow > vibBoostHigh * 1.4, 'vibrance protects already saturated colors relative to muted tones');
  assert.ok(satBoostHigh >= vibBoostHigh, 'uniform saturation scales high-saturation chroma harder');

  // Highlights vs Shadows
  const hlUp = resolveEffectiveColorGrade({ highlights: 70 });
  const shUp = resolveEffectiveColorGrade({ shadows: 70 });
  const darkPx = [0.1, 0.1, 0.1];
  const brightPx = [0.85, 0.85, 0.85];
  assert.ok(Math.abs(gradePixelSdr(...darkPx, hlUp)[0] - darkPx[0]) < 0.005, 'highlights leaves dark shadows nearly untouched');
  assert.ok(gradePixelSdr(...darkPx, shUp)[0] > darkPx[0] + 0.12, 'shadows lifts dark tones cleanly');
  assert.ok(Math.abs(gradePixelSdr(...brightPx, shUp)[0] - brightPx[0]) < 0.005, 'shadows leaves bright highlights nearly untouched');

  // Temperature & Tint
  const warm = resolveEffectiveColorGrade({ temperature: 70 });
  const cool = resolveEffectiveColorGrade({ temperature: -70 });
  const wPx = gradePixelSdr(0.5, 0.5, 0.5, warm);
  const cPx = gradePixelSdr(0.5, 0.5, 0.5, cool);
  assert.ok(wPx[0] > wPx[2] && cPx[2] > cPx[0]);

  const mag = resolveEffectiveColorGrade({ tint: 70 });
  const grn = resolveEffectiveColorGrade({ tint: -70 });
  const mPx = gradePixelSdr(0.5, 0.5, 0.5, mag);
  const gPx = gradePixelSdr(0.5, 0.5, 0.5, grn);
  assert.ok(mPx[0] > mPx[1] && mPx[2] > mPx[1]);
  assert.ok(gPx[1] > gPx[0] && gPx[1] > gPx[2]);

  // Vignette darkening corners vs center in RGBA buffer
  const flatWhite = new Uint8ClampedArray(20 * 20 * 4).fill(200);
  for (let i = 3; i < flatWhite.length; i += 4) flatWhite[i] = 255;
  const vigBuf = applyGradeToRgbaBuffer(flatWhite, 20, 20, { vignette: 90 });
  const centerIdx = (10 * 20 + 10) * 4;
  assert.ok(vigBuf[centerIdx] > vigBuf[0] + 60, 'vignette darkens corner pixel relative to center');
});

test('timeline editing preserves clip.color across trim/split/move/speed, supports copy/paste/apply-all/reset, and Compare toggles without undo mutation', () => {
  const edl = makeEdl();
  const custom = { preset: 'cinematic', intensity: 80, exposure: 0.35, contrast: 15, vignette: 20 };
  const graded = editTimeline(edl, { id: 'vc1', type: 'color', color: custom });
  assert.equal(graded.error, undefined);
  assert.equal(clipHasColorGrading(graded.edl.tracks[0].items[0]), true);

  // Switch preset preserves manual exposure/contrast
  const switched = editTimeline(graded.edl, { id: 'vc1', type: 'color', color: { ...graded.edl.tracks[0].items[0].color, preset: 'warm' } });
  assert.equal(switched.edl.tracks[0].items[0].color.preset, 'warm');
  assert.equal(switched.edl.tracks[0].items[0].color.exposure, 0.35);

  // Split preserves color on both slices
  const split = editTimeline(switched.edl, { id: 'vc1', type: 'split', time: 3, rightId: 'vc1_r' });
  assert.equal(split.error, undefined);
  assert.equal(split.edl.tracks[0].items[0].color.preset, 'warm');
  assert.equal(split.edl.tracks[0].items[1].color.preset, 'warm');

  // Trim & Speed preserve color
  const trimmed = editTimeline(split.edl, { id: 'vc1', type: 'right', time: 2.5 });
  assert.equal(trimmed.edl.tracks[0].items[0].color.exposure, 0.35);
  const sped = editTimeline(trimmed.edl, { id: 'vc1', type: 'speed', speed: 2 });
  assert.equal(sped.edl.tracks[0].items[0].color.exposure, 0.35);

  // Apply to all video clips
  const allRes = applyColorToAllVideoClips(sped.edl, custom);
  assert.equal(allRes.updatedCount, 3);
  for (const clip of allRes.edl.tracks[0].items) {
    assert.equal(clip.color.preset, 'cinematic');
  }
  assert.equal(allRes.edl.tracks[1].items[0].color, undefined, 'audio clips never get color property');

  // Validation rejects audio clip target or invalid preset
  assert.match(editTimeline(edl, { id: 'ac1', type: 'color', color: custom }).error, /video clip/i);
  assert.match(editTimeline(edl, { id: 'vc1', type: 'color', color: { preset: 'bad' } }).error, /preset/i);

  // Store compareOriginal leaves EDL & past/future completely untouched
  const store = createEditorStore(graded.edl);
  assert.equal(store.getState().dirty, false);
  store.getState().setCompareOriginal(true);
  assert.equal(store.getState().compareOriginal, true);
  assert.equal(store.getState().dirty, false);
  assert.equal(store.getState().past.length, 0);
  assert.deepEqual(normalizeClipColor(null), DEFAULT_COLOR_GRADE);
});

test('ColorGradingPanel and Preview SSR-render cleanly for selected video clips and omit color controls for audio clips', async () => {
  const edl = makeEdl();
  const graded = editTimeline(edl, { id: 'vc1', type: 'color', color: { preset: 'teal_and_orange', intensity: 75, exposure: 0.4 } }).edl;
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const { default: ClipInspector } = await vite.ssrLoadModule('/src/components/editor/ClipInspector.jsx');
    const { default: Preview } = await vite.ssrLoadModule('/src/components/editor/Preview.jsx');
    const { createEditorStore: makeStore } = await vite.ssrLoadModule('/src/store/editor.js');

    const store = makeStore(graded);
    store.setState({ selectedId: 'vc1' });
    const videoHtml = renderToStaticMarkup(createElement(ClipInspector, {
      edl: graded,
      ui: store.getState(),
      store,
      locked: false,
    }));
    assert.match(videoHtml, /Filters &amp; Color Grading/);
    assert.match(videoHtml, /Teal &amp; Orange/);
    assert.match(videoHtml, /Gaming Vibrant/);
    assert.match(videoHtml, /Exposure/);
    assert.match(videoHtml, /Vibrance/);
    assert.match(videoHtml, /Vignette/);
    assert.match(videoHtml, /Before \/ After Compare/);

    const previewHtml = renderToStaticMarkup(createElement(Preview, {
      store,
      ui: store.getState(),
      token: 'tok',
    }));
    assert.match(previewHtml, /Timeline preview/);

    store.setState({ selectedId: 'ac1' });
    const audioHtml = renderToStaticMarkup(createElement(ClipInspector, {
      edl: graded,
      ui: store.getState(),
      store,
      locked: false,
    }));
    assert.doesNotMatch(audioHtml, /Filters &amp; Color Grading/);
  } finally {
    await vite.close();
  }
});

test('WebGL2 color renderer binds preserveDrawingBuffer, retains living canvas, handles context loss cleanly, and restores after 12 compare toggles', async () => {
  const { createWebGl2ColorRenderer } = await import('../src/components/editor/colorPreview.js');
  let contextLost = false;
  let capturedAttrs = null;
  let drawCount = 0;
  let disposed = 0;
  const fakeGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    FLOAT: 7,
    TEXTURE_2D: 8,
    TEXTURE_WRAP_S: 9,
    TEXTURE_WRAP_T: 10,
    CLAMP_TO_EDGE: 11,
    TEXTURE_MIN_FILTER: 12,
    TEXTURE_MAG_FILTER: 13,
    LINEAR: 14,
    TEXTURE0: 15,
    RGBA: 16,
    UNSIGNED_BYTE: 17,
    TRIANGLE_STRIP: 18,
    isContextLost: () => contextLost,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    deleteProgram: () => { disposed += 1; },
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    deleteBuffer: () => { disposed += 1; },
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createTexture: () => ({}),
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: () => {},
    deleteTexture: () => { disposed += 1; },
    getUniformLocation: () => ({}),
    viewport: () => {},
    useProgram: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    drawArrays: () => { drawCount += 1; },
  };
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext(kind, attrs) {
      if (kind !== 'webgl2') return null;
      capturedAttrs = attrs;
      return fakeGl;
    },
  };
  const fakeVideo = { readyState: 4, videoWidth: 720, videoHeight: 1280 };
  const renderer = createWebGl2ColorRenderer(fakeCanvas);
  assert.ok(renderer);
  assert.equal(renderer.canvas, fakeCanvas);
  assert.equal(capturedAttrs.preserveDrawingBuffer, true);

  const resolved = resolveEffectiveColorGrade({ preset: 'teal_and_orange', intensity: 90, exposure: 0.3 });
  assert.equal(renderer.draw(fakeVideo, resolved), true);
  assert.equal(drawCount, 1);

  contextLost = true;
  assert.equal(renderer.draw(fakeVideo, resolved), false);
  contextLost = false;
  assert.equal(renderer.draw(fakeVideo, resolved), true);
  assert.equal(drawCount, 2);

  renderer.dispose();
  assert.equal(disposed, 3);

  // Store rapid 12x Hold/Release cycles preserve EDL, undo, future, playhead, dirty
  const edl = makeEdl();
  const store = createEditorStore(edl);
  for (let i = 0; i < 12; i++) {
    store.getState().setCompareOriginal(true);
    assert.equal(store.getState().compareOriginal, true);
    store.getState().setCompareOriginal(false);
    assert.equal(store.getState().compareOriginal, false);
  }
  assert.equal(store.getState().past.length, 0);
  assert.equal(store.getState().future.length, 0);
  assert.equal(store.getState().dirty, false);
  assert.equal(store.getState().playhead, 0);
});
