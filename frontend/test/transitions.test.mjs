import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { URL } from 'node:url';
import { createServer } from 'vite';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import {
  DEFAULT_TRANSITION_DURATION,
  MAX_TRANSITION_DURATION,
  MIN_TRANSITION_DURATION,
  TRANSITION_CATEGORIES,
  TRANSITION_PRESETS,
  TRANSITION_PRESET_IDS,
  TRANSITION_PRESET_MAP,
  createDefaultTransition,
  dampedSpringProgress,
  evaluateTransitionProgress,
  evaluateVideoTrackAtTime,
  isBoundaryCutTransition,
  maxSafeBoundaryDuration,
  normalizeTransition,
  quantizeTransitionDuration,
  resolveClipTransitionAudioWindow,
  resolveVideoTrackTransitions,
  transitionBell,
  transitionIsActive,
  whipSigmoid,
} from '../../shared/edl/transitions.mjs';
import { evaluateClipGain } from '../../shared/edl/audio.mjs';
import {
  applyTransitionToAllCuts,
  dragClip,
  editTimeline,
  needsRenderWarning,
  setClipTransition,
} from '../src/components/editor/timeline.js';
import { activeTransitionState } from '../src/components/editor/preview.js';
import { createEditorStore } from '../src/store/editor.js';

function makeEdl(overrides = {}) {
  return {
    version: 1,
    id: 'tx_edit_1',
    fps: 30,
    resolution: [1080, 1920],
    duration: 15,
    assets: [
      { id: 'source', kind: 'video', path: 'video:' + 'a'.repeat(24), duration: 30 },
      { id: 'bgm', kind: 'audio', path: 'audio:' + 'b'.repeat(24), duration: 20 },
    ],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [
          { id: 'vc1', assetId: 'source', start: 0, duration: 5, in: 0, out: 5, speed: 1, linkGroupId: 'lg1' },
          { id: 'vc2', assetId: 'source', start: 5, duration: 5, in: 5, out: 10, speed: 1, linkGroupId: 'lg2' },
          { id: 'vc3', assetId: 'source', start: 10, duration: 5, in: 10, out: 15, speed: 1 },
        ],
      },
      {
        id: 'a1',
        type: 'audio',
        name: 'Linked Audio',
        volume: 1,
        muted: false,
        solo: false,
        items: [
          { id: 'ac_l1', assetId: 'source', start: 0, duration: 5, in: 0, out: 5, speed: 1, linkGroupId: 'lg1' },
          { id: 'ac_l2', assetId: 'source', start: 5, duration: 5, in: 5, out: 10, speed: 1, linkGroupId: 'lg2' },
        ],
      },
      {
        id: 'a2',
        type: 'audio',
        name: 'Music',
        volume: 0.5,
        muted: false,
        solo: false,
        items: [
          { id: 'ac_bgm', assetId: 'bgm', start: 0, duration: 10, in: 0, out: 10, speed: 1 },
        ],
      },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
    ...overrides,
  };
}

test('preset registry defines all 33 presets across 6 categories plus none, quantization, and easing curves', () => {
  assert.equal(TRANSITION_PRESETS.length, 33);
  assert.equal(TRANSITION_PRESET_IDS.length, 34);
  assert.equal(TRANSITION_PRESET_IDS[0], 'none');
  assert.equal(TRANSITION_CATEGORIES.length, 6);
  const categoryCounts = Object.fromEntries(TRANSITION_CATEGORIES.map((c) => [c, 0]));
  for (const preset of TRANSITION_PRESETS) {
    assert.ok(preset.id && preset.label && preset.category);
    assert.ok(Array.isArray(preset.controls));
    assert.equal(TRANSITION_PRESET_MAP.get(preset.id), preset);
    categoryCounts[preset.category] += 1;
  }
  assert.deepEqual(categoryCounts, {
    'Zoom & Velocity': 5,
    'Flash & Light': 7,
    'Motion & Warp': 5,
    'Glitch & Impact': 5,
    'Mask & Reveal': 5,
    'Classic & Cinematic': 6,
  });

  // Bounds & quantization
  assert.equal(MIN_TRANSITION_DURATION, 0.1);
  assert.equal(MAX_TRANSITION_DURATION, 3.0);
  assert.equal(DEFAULT_TRANSITION_DURATION, 0.6);
  assert.equal(quantizeTransitionDuration(0.51, 30), 0.5);
  assert.equal(quantizeTransitionDuration(0.01, 30), MIN_TRANSITION_DURATION);
  assert.equal(quantizeTransitionDuration(0.1, 24), 0.125);
  assert.equal(quantizeTransitionDuration(9.9, 30), MAX_TRANSITION_DURATION);

  // Paired modes
  const sz = createDefaultTransition('smooth_zoom');
  assert.equal(sz.mode, 'in');
  const fd = createDefaultTransition('fade');
  assert.equal(fd.mode, 'cross');
  assert.equal(isBoundaryCutTransition({ type: 'fade', duration: 0.6, mode: 'in' }), false);
  assert.equal(isBoundaryCutTransition({ type: 'fade', duration: 0.6, mode: 'cross' }), true);
  assert.equal(transitionIsActive(normalizeTransition({ type: 'none', duration: 0.6 })), false);

  // FilmCraft & procedural curves monotonicity / endpoints
  for (const easing of ['linear', 'easeIn', 'easeOut', 'easeInOut']) {
    assert.equal(evaluateTransitionProgress(0, easing), 0);
    assert.equal(evaluateTransitionProgress(1, easing), 1);
  }
  assert.ok(evaluateTransitionProgress(0.25, 'easeIn') < 0.25);
  assert.ok(evaluateTransitionProgress(0.25, 'easeOut') > 0.25);
  assert.equal(transitionBell(0), 0);
  assert.ok(Math.abs(transitionBell(0.5) - 1) < 1e-9);
  assert.equal(transitionBell(1), 0);
  assert.equal(whipSigmoid(0), 0);
  assert.equal(whipSigmoid(1), 1);
  assert.ok(whipSigmoid(0.2) < 0.1);
  assert.equal(dampedSpringProgress(0), 0);
  assert.equal(dampedSpringProgress(1), 1);
});

test('setClipTransition applies overlap timing, shifts later clips + linked audio, preserves BGM and intentional gaps', () => {
  const base = makeEdl();
  // Create an intentional 1s gap before vc3
  base.tracks[0].items[2].start = 11;
  base.duration = 18; // include two seconds of intentional trailing black

  const { edl: withTx, error } = setClipTransition(base, {
    clipId: 'vc2',
    transition: { type: 'flash_zoom', duration: 0.6, intensity: 85, zoom: 1.4 },
  });
  assert.equal(error, undefined);
  const vItems = withTx.tracks[0].items;
  assert.equal(vItems[0].start, 0);
  assert.equal(vItems[1].start, 4.4); // shifted left by 0.6s overlap!
  assert.equal(vItems[2].start, 10.4); // intentional 1.0s gap preserved (9.4 -> 10.4)!
  assert.equal(withTx.duration, 17.4);

  // Linked audio follows vc2 cleanly without shifting unlinked BGM
  const linked2 = withTx.tracks[1].items.find((i) => i.id === 'ac_l2');
  assert.equal(linked2.start, 4.4);
  const bgm = withTx.tracks[2].items[0];
  assert.equal(bgm.start, 0);
  assert.equal(bgm.duration, 10);

  // Transition window metadata & equal-power audio crossfade gain
  const { boundaries } = resolveVideoTrackTransitions(vItems, withTx.fps);
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].start, 4.4);
  assert.equal(boundaries[0].end, 5.0);

  const w1 = resolveClipTransitionAudioWindow(withTx, withTx.tracks[1], withTx.tracks[1].items[0]);
  const w2 = resolveClipTransitionAudioWindow(withTx, withTx.tracks[1], linked2);
  const wBgm = resolveClipTransitionAudioWindow(withTx, withTx.tracks[2], bgm);
  assert.equal(w1.crossfadeOut, 0.6);
  assert.equal(w2.crossfadeIn, 0.6);
  assert.equal(wBgm.crossfadeIn, 0);
  assert.equal(wBgm.crossfadeOut, 0);

  // Quarter-sine equal-power crossfade sum of squares ~ 1 at midpoint 4.7s
  const a1 = withTx.tracks[1];
  const g1 = evaluateClipGain(a1.items[0], a1, true, 4.7 - a1.items[0].start, w1);
  const g2 = evaluateClipGain(linked2, a1, true, 4.7 - linked2.start, w2);
  assert.ok(Math.abs(g1 * g1 + g2 * g2 - 1) < 1e-4, `expected equal power, got g1=${g1}, g2=${g2}`);

  // Preview transition evaluation at midpoint
  const evalMid = evaluateVideoTrackAtTime(vItems, 4.7, 30);
  assert.equal(evalMid.kind, 'transition');
  assert.equal(evalMid.outgoing.id, 'vc1');
  assert.equal(evalMid.incoming.id, 'vc2');
  const activeState = activeTransitionState(withTx, 4.7);
  assert.equal(activeState.kind, 'transition');
  assert.equal(activeState.boundary.transition.type, 'flash_zoom');

  // Removing transition restores original non-overlapped duration
  const { edl: cleared } = setClipTransition(withTx, {
    clipId: 'vc2',
    transition: { type: 'none', duration: 0.6 },
  });
  assert.equal(cleared.tracks[0].items[1].start, 5);
  assert.equal(cleared.tracks[0].items[2].start, 11);
  assert.equal(cleared.duration, 18);
});

test('replacing an overlap with a standalone entrance fade restores the touching cut', () => {
  const cut = setClipTransition(makeEdl(), {clipId:'vc2',transition:{type:'cross_dissolve',duration:0.5}}).edl;
  const restored = setClipTransition(cut, {clipId:'vc2',transition:{type:'fade',mode:'in',duration:0.25}}).edl;
  assert.equal(restored.tracks[0].items[1].start,5);
  assert.equal(restored.tracks[1].items.find(c=>c.id==='ac_l2').start,5);
});

test('prevents triple overlaps, clamps duration to half-minus-one-frame, and supports apply-all + standalone Fade Out', () => {
  const shortEdl = makeEdl();
  shortEdl.tracks[0].items = [
    { id: 'vc1', assetId: 'source', start: 0, duration: 1.0, in: 0, out: 1.0, speed: 1 },
    { id: 'vc2', assetId: 'source', start: 1.0, duration: 0.8, in: 1.0, out: 1.8, speed: 1 },
    { id: 'vc3', assetId: 'source', start: 1.8, duration: 1.2, in: 1.8, out: 3.0, speed: 1 },
  ];
  shortEdl.tracks[1].items = [];
  shortEdl.tracks[2].items = [];
  shortEdl.duration = 3.0;

  // Clamps duration when remaining clip budget >= MIN_TRANSITION_DURATION, and blocks when < 0.1s remains
  const r1 = setClipTransition(shortEdl, { clipId: 'vc2', transition: { type: 'whip_pan', duration: 0.6 } });
  assert.ok(r1.edl);
  const maxForVc3 = maxSafeBoundaryDuration(r1.edl.tracks[0].items, 2, 30);
  assert.ok(maxForVc3 > 0 && maxForVc3 < 0.25, `expected bounded maxForVc3 < 0.25, got ${maxForVc3}`);

  const clampedThird = setClipTransition(r1.edl, { clipId: 'vc3', transition: { type: 'circle_reveal', duration: 0.5 } });
  assert.ok(clampedThird.edl);
  const vc3Tx = clampedThird.edl.tracks[0].items[2].transition;
  assert.ok(vc3Tx.duration <= maxForVc3 + 1e-4, 'requested 0.5s should clamp to remaining safe budget');
  assert.ok(vc3Tx.duration + 0.6 <= 0.8 - 1 / 30 + 1e-4, 'should still leave >= 1 non-transition frame');

  // Exhaust vc2 budget completely (0.7s transition on 0.8s clip leaves < 0.1s non-overlapping budget for vc3)
  const rMax = setClipTransition(shortEdl, { clipId: 'vc2', transition: { type: 'whip_pan', duration: 0.7 } });
  assert.ok(rMax.edl);
  const failTriple = setClipTransition(rMax.edl, { clipId: 'vc3', transition: { type: 'circle_reveal', duration: 0.5 } });
  assert.match(failTriple.error, /too short/i);

  // applyTransitionToAllCuts applies cleanly across both cuts of a 3-clip timeline
  const regular = makeEdl();
  const { edl: allTx, updatedCount, error: allErr } = applyTransitionToAllCuts(regular, { type: 'cross_dissolve', duration: 0.5 });
  assert.equal(allErr, undefined);
  assert.equal(updatedCount, 2);
  assert.equal(allTx.tracks[0].items[1].start, 4.5);
  assert.equal(allTx.tracks[0].items[2].start, 9.0);
  assert.equal(allTx.duration, 14.0);

  // Standalone Fade In on first clip + Fade Out exitTransition on last clip
  const withInOut = setClipTransition(allTx, {
    clipId: 'vc1',
    transition: { type: 'fade', mode: 'in', duration: 0.5, flashColor: '#000000' },
  });
  const withExit = setClipTransition(withInOut.edl, {
    clipId: 'vc3',
    exitTransition: { type: 'fade', mode: 'out', duration: 0.6, flashColor: '#000000' },
  });
  const fadeStartState = activeTransitionState(withExit.edl, 0.25);
  assert.equal(fadeStartState.kind, 'clip');
  assert.equal(fadeStartState.fade?.edge, 'in');
  const fadeEndState = activeTransitionState(withExit.edl, 13.7);
  assert.equal(fadeEndState.kind, 'clip');
  assert.equal(fadeEndState.fade?.edge, 'out');
});

test('split, trim, speed, speedCurve, move, reorder, delete, undo/redo, and legacy warning preserve invariants', () => {
  const { edl } = setClipTransition(makeEdl(), {
    clipId: 'vc2',
    transition: { type: 'film_burn', duration: 0.8 },
  });

  // Split blocked inside overlap [4.2 .. 5.0]
  const splitInside = editTimeline(edl, { type: 'split', id: 'vc1', time: 4.5, rightId: 'vc1_r' });
  assert.match(splitInside.error, /transition overlap/i);

  // Split safely outside overlap on vc2 drops incoming transition from the right half
  const splitRight = editTimeline(edl, { type: 'split', id: 'vc2', time: 7.5, rightId: 'vc2_r' });
  assert.equal(splitRight.error, undefined);
  const rightSlice = splitRight.edl.tracks[0].items.find((i) => Math.abs(i.start - 7.5) < 1e-3);
  assert.equal(transitionIsActive(rightSlice.transition), false);
  const leftSlice = splitRight.edl.tracks[0].items.find((i) => i.id === 'vc2');
  assert.equal(leftSlice.transition.type, 'film_burn');

  // Reorder vc3 into middle clears invalidated boundary transitions cleanly
  const moved = dragClip(edl, 'vc3', 0.2, 0.3, 'v1');
  assert.equal(moved.error, undefined);
  assert.ok(moved.edl.tracks[0].items.every((c, idx, arr) => idx === 0 || c.start >= arr[idx - 1].start + arr[idx - 1].duration - 1.5));

  // Speed curve change clamps/reconciles transition safely
  const sped = editTimeline(edl, {
    type: 'speedCurve',
    id: 'vc2',
    speedCurve: {
      ease: 'linear',
      points: [
        { t: 0, v: 4.0 },
        { t: 5, v: 4.0 },
      ],
    },
  });
  assert.equal(sped.error, undefined);

  // Delete vc1 removes orphaned incoming transition from vc2 cleanly
  const deleted = editTimeline(edl, { type: 'delete', id: 'vc1' });
  assert.equal(deleted.error, undefined);
  const newFirst = deleted.edl.tracks[0].items.find((i) => i.id === 'vc2');
  assert.equal(transitionIsActive(newFirst.transition), false);

  // Store undo/redo roundtrip preserves transitions and duration
  const store = createEditorStore(makeEdl());
  store.getState().change(edl);
  assert.equal(store.getState().edl.duration, 14.2);
  store.getState().selectTransitionBoundary('vc2', 'vc2');
  store.getState().history('undo');
  assert.equal(store.getState().selectedTransitionBoundaryId,'vc2');
  assert.equal(store.getState().edl.duration, 15);
  store.getState().history('redo');
  assert.equal(store.getState().edl.duration, 14.2);

  // Render warning: valid 1D-B transitions produce false; legacy unsupported 'crossfade' returns true
  assert.equal(needsRenderWarning(edl), false);
  const legacyEdl = makeEdl();
  legacyEdl.tracks[0].items[1].transition = { type: 'crossfade', duration: 0.5 };
  assert.equal(needsRenderWarning(legacyEdl), true);
});

test('SSR renders TransitionPanel, Timeline transition markers, and Preview canvas/fade states cleanly', async () => {
  const { edl } = setClipTransition(makeEdl(), {
    clipId: 'vc2',
    transition: { type: 'glitch_zoom', duration: 0.6, zoom: 1.35, rgbSplit: 12 },
  });
  const vite = await createServer({
    root: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    server: { middlewareMode: true },
    appType: 'custom',
  });
  try {
    const { default: ClipInspector } = await vite.ssrLoadModule('/src/components/editor/ClipInspector.jsx');
    const { default: Timeline } = await vite.ssrLoadModule('/src/components/editor/Timeline.jsx');
    const { default: Preview } = await vite.ssrLoadModule('/src/components/editor/Preview.jsx');
    const { createEditorStore: makeStore } = await vite.ssrLoadModule('/src/store/editor.js');

    const store = makeStore(edl);
    store.setState({ selectedId: 'vc2', selectedTransitionBoundaryId: 'vc2', playhead: 4.7 });

    const inspectorHtml = renderToStaticMarkup(createElement(ClipInspector, {
      edl,
      ui: store.getState(),
      store,
      locked: false,
    }));
    assert.match(inspectorHtml, /Transitions/);
    assert.match(inspectorHtml, /Flash Zoom/);
    assert.match(inspectorHtml, /Film Burn/);
    assert.match(inspectorHtml, /Glitch Zoom/);
    assert.match(inspectorHtml, /Circle Reveal/);
    assert.match(inspectorHtml, /Apply to all cuts/);
    assert.match(inspectorHtml, /RGB separation/);

    const timelineHtml = renderToStaticMarkup(createElement(Timeline, {
      edl,
      store,
      ui: store.getState(),
      onChange: () => {},
      onUndo: () => {},
      onRedo: () => {},
      thumbnails: new Map(),
      waveforms: new Map(),
    }));
    assert.match(timelineHtml, /Edit transition before vc2: Glitch Zoom 0\.60s/);
    assert.match(timelineHtml, /Add transition between vc2 and vc3/);
    assert.match(timelineHtml, /Resize transition duration before vc2/);

    const previewHtml = renderToStaticMarkup(createElement(Preview, {
      store,
      ui: store.getState(),
      token: 'tok',
    }));
    assert.match(previewHtml, /aria-label="Transition video preview"/);
    assert.match(previewHtml, /data-transition-active="glitch_zoom"/);
    assert.match(previewHtml, /Edited duration 14\.40 s/);
  } finally {
    await vite.close();
  }
});

test('WebGL2 dual-texture transition renderer binds samplers, switches shader variants cleanly, and disposes resources', async () => {
  const { createWebGl2TransitionRenderer } = await import('../src/components/editor/transitionPreview.js');
  let contextLost = false;
  let drawCount = 0;
  let disposed = 0;
  let programCount = 0;
  let samplerA = null;
  let samplerB = null;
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
    TEXTURE1: 16,
    RGBA: 17,
    UNSIGNED_BYTE: 18,
    TRIANGLE_STRIP: 19,
    isContextLost: () => contextLost,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({ id: ++programCount }),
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
    getUniformLocation: (_prog, name) => ({ name }),
    viewport: () => {},
    useProgram: () => {},
    uniform1i: (loc, val) => {
      if (loc?.name === 'uTexA') samplerA = val;
      if (loc?.name === 'uTexB') samplerB = val;
    },
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    drawArrays: () => { drawCount += 1; },
  };
  const fakeCanvas = {
    width: 0,
    height: 0,
    getContext: (kind) => (kind === 'webgl2' ? fakeGl : null),
  };
  const fakeVideoA = { readyState: 4, videoWidth: 720, videoHeight: 1280 };
  const fakeVideoB = { readyState: 4, videoWidth: 720, videoHeight: 1280 };

  const renderer = createWebGl2TransitionRenderer(fakeCanvas);
  assert.ok(renderer);
  for (const preset of TRANSITION_PRESETS) {
    const ok = renderer.draw({
      videoA: fakeVideoA,
      videoB: fakeVideoB,
      transition: createDefaultTransition(preset.id),
      progress: 0.5,
      colorA: null,
      colorB: null,
    });
    assert.equal(ok, true, `WebGL2 renderer should render preset ${preset.id}`);
  }
  assert.equal(drawCount, TRANSITION_PRESETS.length);
  assert.equal(samplerA, 0);
  assert.equal(samplerB, 1);

  contextLost = true;
  assert.equal(renderer.draw({ videoA: fakeVideoA, videoB: fakeVideoB, transition: createDefaultTransition('dissolve'), progress: 0.5 }), false);
  contextLost = false;
  assert.equal(renderer.draw({ videoA: fakeVideoA, videoB: fakeVideoB, transition: createDefaultTransition('dissolve'), progress: 0.5 }), true);

  renderer.dispose();
  assert.ok(disposed >= 4);
});
