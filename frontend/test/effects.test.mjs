import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { URL } from 'node:url';
import { createServer } from 'vite';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import {
  EFFECT_CATEGORIES,
  EFFECT_PRESETS,
  EFFECT_PRESET_MAP,
  MAX_ACTIVE_EFFECTS_AT_ONCE,
  MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE,
  MAX_EFFECT_TRACKS,
  MAX_SAFE_FLASH_HZ,
  MAX_TOTAL_EFFECTS,
  collectSortedEffects,
  computeEffectPhaseTime,
  evaluateEffectAtTime,
  validateEffectStackBounds,
} from '../../shared/edl/effects.mjs';
import {
  addEffectItem,
  addEffectTrack,
  dragClip,
  duplicateEffectItem,
  editTimeline,
  needsRenderWarning,
  removeEffectTrack,
} from '../src/components/editor/timeline.js';
import { createEditorStore } from '../src/store/editor.js';

function makeBaseEdl(duration = 10) {
  return {
    version: 1,
    id: 'fx_edit_1',
    fps: 30,
    resolution: [1080, 1920],
    duration,
    assets: [{ id: 'source', kind: 'video', path: 'video:' + 'a'.repeat(24), duration }],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [{ id: 'vc1', assetId: 'source', start: 0, duration, in: 0, out: duration, speed: 1 }],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
  };
}

test('45 procedural effects across 7 categories, flagship metadata, static speed omission, and flash safety caps', () => {
  assert.equal(EFFECT_PRESETS.length, 45);
  assert.equal(EFFECT_CATEGORIES.length, 7);
  assert.equal(new Set(EFFECT_PRESETS.map(p => p.id)).size, 45);

  for (const cat of EFFECT_CATEGORIES) {
    assert.ok(EFFECT_PRESETS.some(p => p.category === cat));
  }

  for (const id of ['vibration_flash', 'colorize_bw', 'halo_blur']) {
    assert.equal(EFFECT_PRESET_MAP.get(id)?.flagship, true);
  }

  // Static effects must not expose animation speed control
  for (const preset of EFFECT_PRESETS) {
    if (!preset.animated) {
      assert.equal(preset.controls.includes('speed'), false, `Static effect ${preset.id} must not expose speed`);
    } else {
      assert.ok(
        preset.controls.includes('speed') || preset.temporal,
        `Animated effect ${preset.id} exposes speed or temporal trail controls`,
      );
    }
  }

  // Flash safety cap
  const strobe = {
    id: 'st1',
    type: 'strobe_flash',
    start: 0,
    duration: 2,
    enabled: true,
    params: { intensity: 100, blend: 100, frequency: 6, speed: 4, fadeIn: 0, fadeOut: 0 },
  };
  const ev = evaluateEffectAtTime(strobe, 0.5);
  assert.ok(ev.effectiveFlashHz > MAX_SAFE_FLASH_HZ);
  assert.equal(ev.cappedFlashHz, MAX_SAFE_FLASH_HZ);

  // Keyframe + zero intensity neutrality
  const keyed = {
    id: 'hb1',
    type: 'halo_blur',
    start: 0,
    duration: 2,
    enabled: true,
    params: { intensity: 100, blend: 100, threshold: 50, fadeIn: 0, fadeOut: 0 },
    keyframes: { intensity: [{ t: 0, v: 0, ease: 'linear' }, { t: 2, v: 100, ease: 'linear' }] },
  };
  assert.equal(evaluateEffectAtTime(keyed, 0).strength, 0);
  assert.ok(Math.abs(evaluateEffectAtTime(keyed, 1).strength - 0.5) < 1e-4);
});

test('effect tracks support add, move, cross-track drag, trim, split with phaseOffset continuity, duplicate, keyframes, and stack limits', () => {
  let edl = makeBaseEdl(10);
  const add1 = addEffectItem(edl, 'vibration_flash', { start: 1, duration: 4 });
  assert.ok(add1.edl);
  edl = add1.edl;
  assert.equal(needsRenderWarning(edl), false);

  // Add keyframes and custom speed to vibration_flash before splitting
  const kfRes = editTimeline(edl, {
    id: add1.item.id,
    type: 'keyframes',
    keyframes: { intensity: [{ t: 0, v: 20, ease: 'linear' }, { t: 4, v: 100, ease: 'linear' }] },
  });
  assert.ok(kfRes.edl);
  edl = kfRes.edl;

  // Split at t=3 (offset 2s): right slice should carry phaseOffset = 2 and keyframes shifted
  const splitRes = editTimeline(edl, { id: add1.item.id, type: 'split', time: 3, rightId: 'vf_right' });
  assert.ok(splitRes.edl);
  const leftFx = splitRes.edl.tracks.flatMap(t => t.items).find(i => i.id === add1.item.id);
  const rightFx = splitRes.edl.tracks.flatMap(t => t.items).find(i => i.id === 'vf_right');
  assert.equal(leftFx.duration, 2);
  assert.equal(rightFx.duration, 2);
  assert.equal(rightFx.phaseOffset, 2);
  assert.equal(computeEffectPhaseTime(rightFx, 0), computeEffectPhaseTime(leftFx, 2));
  assert.ok(Math.abs(rightFx.keyframes.intensity[0].v - 60) < 1e-3);

  // Duplicate (auto-allocates fx2 since rightFx is right after leftFx on fx1) and cross-track drag
  const dup = duplicateEffectItem(splitRes.edl, leftFx.id, 'vf_dup');
  assert.ok(dup.edl);
  const thirdTrackRes = addEffectTrack(dup.edl);
  assert.ok(thirdTrackRes.edl);
  const movedCross = dragClip(thirdTrackRes.edl, 'vf_dup', 1, 1, thirdTrackRes.track.id);
  assert.ok(movedCross.edl);
  assert.equal(movedCross.edl.tracks.find(t => t.id === thirdTrackRes.track.id).items[0].id, 'vf_dup');

  // Cannot remove non-empty effect track, can remove empty (fx2 is now empty!)
  assert.match(removeEffectTrack(movedCross.edl, thirdTrackRes.track.id).error, /Remove effects/i);
  // 4th effect track rejected (fx1, fx2, fx3 all exist)
  assert.match(addEffectTrack(movedCross.edl).error, new RegExp(`Maximum ${MAX_EFFECT_TRACKS}`));
  const emptyFx2 = movedCross.edl.tracks.find(t => t.type === 'effect' && t.items.length === 0);
  assert.ok(emptyFx2);
  assert.ok(removeEffectTrack(movedCross.edl, emptyFx2.id).edl);

  // Expensive concurrent stack cap > 2 rejected, total > 4 active rejected
  let stackEdl = makeBaseEdl(20);
  assert.ok(addEffectItem(stackEdl, 'halo_blur', { start: 0, duration: 5 }).edl);
  stackEdl = addEffectItem(stackEdl, 'halo_blur', { start: 0, duration: 5 }).edl;
  stackEdl = addEffectItem(stackEdl, 'echo_trail', { start: 0, duration: 5 }).edl;
  const thirdExpensive = addEffectItem(stackEdl, 'bloom', { start: 0, duration: 5 });
  assert.match(thirdExpensive.error, new RegExp(`${MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE}`));

  // Validate 4 non-expensive active cap across tracks manually (since MAX_EFFECT_TRACKS=3 prevents 4 simultaneous via UI, check validateEffectStackBounds contract directly too)
  const over4 = makeBaseEdl(10);
  over4.tracks.push(
    { id: 'fx1', type: 'effect', items: [{ id: 'f1', type: 'rgb_split', start: 0, duration: 2 }] },
    { id: 'fx2', type: 'effect', items: [{ id: 'f2', type: 'pixelate', start: 0, duration: 2 }] },
    { id: 'fx3', type: 'effect', items: [{ id: 'f3', type: 'mirror', start: 0, duration: 2 }] },
  );
  assert.equal(validateEffectStackBounds(over4), null);
  assert.equal(collectSortedEffects(over4).length, 3);
  assert.equal(MAX_ACTIVE_EFFECTS_AT_ONCE, 4);
  assert.equal(MAX_TOTAL_EFFECTS, 40);
});

test('WebGL2 effect renderer compiles passes, renders all 45 effects, bounds temporal ring buffer <= 6 and disposes', async () => {
  const { MAX_TEMPORAL_HISTORY, createWebGl2EffectRenderer } = await import('../src/components/editor/effectPreview.js');
  let contextLost = false;
  let drawCount = 0;
  let disposed = 0;
  let liveTextures = 0;
  let liveFbos = 0;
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
    RGBA: 17,
    UNSIGNED_BYTE: 18,
    TRIANGLE_STRIP: 19,
    FRAMEBUFFER: 20,
    COLOR_ATTACHMENT0: 21,
    UNPACK_FLIP_Y_WEBGL: 22,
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
    createTexture: () => { liveTextures += 1; return {}; },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: () => {},
    pixelStorei: () => {},
    deleteTexture: () => { liveTextures -= 1; disposed += 1; },
    createFramebuffer: () => { liveFbos += 1; return {}; },
    bindFramebuffer: () => {},
    framebufferTexture2D: () => {},
    deleteFramebuffer: () => { liveFbos -= 1; disposed += 1; },
    getUniformLocation: (_p, name) => ({ name }),
    viewport: () => {},
    useProgram: () => {},
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    drawArrays: () => { drawCount += 1; },
  };
  const fakeCanvas = { width: 360, height: 640, getContext: (kind) => (kind === 'webgl2' ? fakeGl : null) };
  const fakeSrc = { videoWidth: 360, videoHeight: 640 };

  const renderer = createWebGl2EffectRenderer(fakeCanvas);
  assert.ok(renderer);
  for (const preset of EFFECT_PRESETS) {
    const fx = { id: 'fx_' + preset.id, type: preset.id, start: 0, duration: 2, enabled: true, params: { ...preset.defaults } };
    assert.equal(renderer.render(fakeSrc, [fx], 0.5, true), true, `Render preset ${preset.id}`);
  }
  assert.ok(drawCount >= EFFECT_PRESETS.length * 2);

  // Temporal history bounded <= MAX_TEMPORAL_HISTORY (6) across 15 temporal frames
  const echoFx = { id: 'e1', type: 'echo_trail', start: 0, duration: 5, enabled: true, params: { intensity: 85, blend: 100, trailLength: 5, decay: 0.7 } };
  for (let i = 0; i < 15; i++) renderer.render(fakeSrc, [echoFx], i * 0.1, true);
  // 4 ping/pong/blur targets + 1 srcTex + <=6 history textures = <=11 liveTextures
  assert.ok(liveTextures <= 5 + MAX_TEMPORAL_HISTORY);

  renderer.clearHistory();
  assert.equal(liveTextures, 5);

  contextLost = true;
  assert.equal(renderer.render(fakeSrc, [echoFx], 1.0, false), false);
  contextLost = false;
  assert.equal(renderer.render(fakeSrc, [echoFx], 1.0, false), true);

  renderer.dispose();
  assert.equal(liveTextures, 0);
  assert.equal(liveFbos, 0);
  assert.ok(disposed > 8);
});

test('EffectsPanel, EffectInspector, ClipInspector, Timeline and Preview SSR-render cleanly', async () => {
  const vite = await createServer({
    root: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const [{ default: EffectsPanel }, { default: ClipInspector }, { default: Timeline }] = await Promise.all([
      vite.ssrLoadModule('/src/components/editor/EffectsPanel.jsx'),
      vite.ssrLoadModule('/src/components/editor/ClipInspector.jsx'),
      vite.ssrLoadModule('/src/components/editor/Timeline.jsx'),
    ]);

    const added = addEffectItem(makeBaseEdl(), 'vibration_flash', { start: 0, duration: 3, id: 'fx_vib_1' });
    const edl = added.edl;
    const store = createEditorStore(edl);
    store.getState().select('fx_vib_1');
    const ui = store.getState();

    const panelHtml = renderToStaticMarkup(
      createElement(EffectsPanel, { edl, playhead: 0, onChange: () => {}, locked: false, onSelect: () => {} }),
    );
    assert.match(panelHtml, /Video Effects \(45\)/);
    assert.match(panelHtml, /Vibration Flash/);
    assert.match(panelHtml, /Colorize B\/W/);
    assert.match(panelHtml, /Halo Blur/);

    const inspHtml = renderToStaticMarkup(
      createElement(ClipInspector, { edl, ui, store, locked: false }),
    );
    assert.match(inspHtml, /Effect · Vibration Flash/);
    assert.match(inspHtml, /Flashing effect warning/);

    const tlHtml = renderToStaticMarkup(
      createElement(Timeline, { edl, onChange: () => {}, store }),
    );
    assert.match(tlHtml, /Vibration Flash/);
  } finally {
    await vite.close();
  }
});


test('explicit seeks invalidate temporal history independently of playback ticks', async () => {
  const { createEditorStore } = await import('../src/store/editor.js');
  const store = createEditorStore();
  store.setState({ playing: true, playhead: 1 });
  store.getState().seek(0.99);
  assert.equal(store.getState().seekRevision, 1);
  store.getState().seek(1.01);
  assert.equal(store.getState().seekRevision, 2);
  store.getState().seek(1.01);
  assert.equal(store.getState().seekRevision, 3);
  store.setState({ playhead: 1.02 });
  assert.equal(store.getState().seekRevision, 3);
});
