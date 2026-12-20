import assert from 'node:assert/strict';
import test from 'node:test';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import { dragClip, editTimeline, needsRenderWarning, pixelsToSeconds, rulerTicks, snapTargets, snapTime, wantsShortcut } from '../src/components/editor/timeline.js';
import { createEditorStore } from '../src/store/editor.js';

function document() {
  return {
    version: 1, id: 'edit', duration: 10, fps: 30, resolution: [1080, 1920],
    tracks: [{ type: 'video', id: 'v', items: [{ id: 'a', assetId: 'movie', start: 1, duration: 4, in: 3, out: 11, speed: 2 }] },
      { type: 'audio', id: 's', items: [{ id: 'b', assetId: 'movie', start: 0, duration: 1, in: 0, out: 1 }] }],
    assets: [{ id: 'movie', path: 'video:source', kind: 'video', duration: 15 }], captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { width: 1080, height: 1920, format: 'mp4', fps: 30, bitrate: null },
  };
}
const edit = (edl, type, time, rightId) => editTimeline(edl, { id: 'a', type, time, rightId });

test('slicing preserves effective speed and easing phase, including held keyframes', async () => {
  const { prepareSpeedCurve, compileClipTiming, sliceSpeedCurve, sourceOffsetToOutputOffset } = await import('../../shared/edl/timing.mjs');
  const { sliceClipKeyframes, evaluateKeyframeTrack } = await import('../../shared/edl/keyframes.mjs');
  const clip = { in:0, out:16, speedCurve:{ points:[{t:0,v:0.25},{t:16,v:8}] } };
  clip.speedCurve = prepareSpeedCurve(clip);
  const duration = compileClipTiming(clip).duration;
  assert.ok(Math.abs(duration - Math.log(32)*16/7.75) < 1e-8);
  const slice = { in:1.3, out:12.7, speedCurve:sliceSpeedCurve(clip,1.3,12.7) };
  for (let i=0; i<=10; i++) {
    const u = i*1.14;
    assert.ok(Math.abs(sourceOffsetToOutputOffset(slice,u) -
      (sourceOffsetToOutputOffset(clip,1.3+u)-sourceOffsetToOutputOffset(clip,1.3))) < 1e-8);
  }
  for (const ease of ['easeIn','easeOut','easeInOut']) {
    const frames = [{t:1,v:1,ease},{t:4,v:3}];
    for (const [start,end] of [[0,.5],[2,3.8],[4.1,5]]) {
      const cropped = sliceClipKeyframes({scale:frames},start,end).scale;
      for (let j=0;j<=10;j++) {
        const t=(end-start)*j/10;
        assert.ok(Math.abs(evaluateKeyframeTrack(cropped,t,1)-evaluateKeyframeTrack(frames,start+t,1))<1e-8);
      }
    }
  }
});

test('deleting the last clip leaves zero edited duration and blocks export', () => {
  const edl = document();
  edl.tracks[1].items = [];
  const empty = edit(edl, 'delete').edl;
  assert.equal(empty.duration, 0);
  assert.equal(needsRenderWarning(empty), true);
  assert.equal(empty.assets, edl.assets);
});

test('body drag reorders in either direction, preserves gaps and can extend output into workspace', () => {
  const edl = document();
  const clip = edl.tracks[0].items[0];
  edl.tracks[0].items.push({ ...clip, id: 'c', start: 6 }, { ...clip, id: 'd', start: 10 });
  edl.duration = 14;
  const first = dragClip(edl, 'd', 1, 2).edl;
  assert.deepEqual(first.tracks[0].items.map(c => [c.id, c.start]), [['d',1], ['a',6], ['c',10]]);
  const back = dragClip(first, 'd', 10, 13).edl;
  assert.deepEqual(back, edl);
  const later = dragClip(edl, 'a', 20, 21).edl;
  assert.equal(later.duration, 24);
  assert.equal(later.tracks[0].items[1], edl.tracks[0].items[1]);
  assert.deepEqual(rulerTicks(100000, 64, 900, 902), [900,901,902]);
});

test('split preserves both halves’ source in/out, duration, speed and continuity', () => {
  const input = document();
  const [left, right] = edit(input, 'split', 2.5, 'new').edl.tracks[0].items;
  assert.deepEqual(left, { id: 'a', assetId: 'movie', start: 1, duration: 1.5, in: 3, out: 6, speed: 2 });
  assert.deepEqual(right, { id: 'new', assetId: 'movie', start: 2.5, duration: 2.5, in: 6, out: 11, speed: 2 });
  assert.equal(left.out, right.in);
  for (const clip of [left, right]) assert.equal(clip.out - clip.in, clip.duration * clip.speed);
  assert.deepEqual(input, document());
});

test('trim respects one frame, source bounds, timeline limits and speed', () => {
  const e = document();
  assert.equal(edit(e, 'left', 0).edl.tracks[0].items[0].in, 1);
  assert.equal(edit(e, 'right', 7).edl.tracks[0].items[0].out, 15);
  assert.ok(edit(e, 'right', 7.01).error);
  assert.ok(edit(e, 'left', -1).error);
  assert.ok(edit(e, 'move', 7).error);
  for (const t of [1, 1.01, 4.99, 5]) assert.ok(edit(e, 'split', t, 'new').error);
  assert.ok(edit(e, 'split', 1 + 1 / 30, 'new').edl);
  assert.ok(edit(e, 'right', 1.01).error);
});

test('delete retains shared assets and unrelated items; all operations reject dangling references and ID collisions', () => {
  const e = document();
  assert.ok(edit(e, 'split', 3, 'b').error);
  const removed = edit(e, 'delete').edl;
  assert.deepEqual(removed.tracks[0].items, []);
  assert.equal(removed.assets, e.assets);
  assert.equal(removed.tracks[1], e.tracks[1]);
  e.tracks[1].items[0].assetId = 'missing';
  for (const type of ['move', 'left', 'right', 'split', 'delete']) assert.match(edit(e, type, 3, 'new').error, /asset/);
  e.tracks[1].items[0].id = 'a';
  assert.match(edit(e, 'delete').error, /Duplicate item/);
});

test('ripple off permits abutment, rejects collisions, and never moves other clips', () => {
  const e = document();
  const neighbor = { ...e.tracks[0].items[0], id: 'next', start: 6 };
  e.tracks[0].items.push(neighbor);
  assert.equal(edit(e, 'move', 2).edl.tracks[0].items[1], neighbor);
  assert.ok(edit(e, 'move', 2.1).error);
  assert.ok(edit(e, 'right', 6.1).error);
  assert.equal(edit(e, 'delete').edl.tracks[0].items[0], neighbor);
});

test('text split introduces no asset fields and timed effects vs fades trim safely', () => {
  const e = document();
  e.tracks[0] = { type: 'text', id: 't', items: [{ id: 'a', start: 1, duration: 4, text: 'Title', style: 'plain' }] };
  const halves = edit(e, 'split', 2, 'new').edl.tracks[0].items;
  assert.equal(halves[1].text, 'Title');
  assert.ok(halves.every(item => !('in' in item) && !('out' in item)));
  const media = document();
  media.tracks[0].items[0].fadeOut = 1.5;
  const fadedTrim = edit(media, 'right', 2);
  assert.equal(fadedTrim.edl.tracks[0].items[0].fadeOut, 1);
  media.tracks[0].items[0].reverse = true;
  assert.ok(edit(media, 'right', 3).error);
});

test('eight-pixel snapping uses nearest legal edge, priority, then earlier time at any zoom', () => {
  const list = [{ kind: 'marker', time: 6, id: 'm' }, { kind: 'playhead', time: 8, id: '' }];
  assert.equal(snapTime(7, [0], list, 8, () => true), 8);
  assert.equal(snapTime(7, [0], list, 9, () => true), 7);
  assert.equal(snapTime(7, [0], list, 8, t => t < 8), 6);
  assert.equal(snapTime(7, [0], list.map(t => ({ ...t, kind: 'edge' })), 8, () => true), 6);
  assert.equal(snapTime(2.1, [0, 4], list, 32, () => true), 2);
  assert.equal(pixelsToSeconds(16, 32), 0.5);
  assert.deepEqual(rulerTicks(2, 64), [0, 1, 2]);
});

test('scene cuts map asset source time through trim and speed; dragged edges are excluded', () => {
  const targets = snapTargets(document(), 'a', 0, [{ id: 'mark', time: 3 }],
    [{ assetId: 'movie', time: 7 }, { assetId: 'movie', time: 13 }, { assetId: 'other', time: 5 }]);
  assert.deepEqual(targets.filter(t => t.kind === 'scene'), [{ kind: 'scene', id: 'a', time: 3 }]);
  assert.ok(!targets.some(t => t.kind === 'edge' && t.id === 'a'));
  assert.ok(targets.some(t => t.kind === 'marker'));
});

test('renderer warning allows multi-track audio and flags unsupported features or missing layouts', () => {
  const e = document();
  assert.equal(needsRenderWarning(e), false);
  e.tracks[1].items = [];
  const clip = e.tracks[0].items[0];
  Object.assign(clip, { start: 0, duration: 10, in: 0, out: 10, speed: 1, volume: 0.5 });
  assert.equal(needsRenderWarning(e), false);
  clip.reverse = true;
  assert.equal(needsRenderWarning(e), true);
  clip.reverse = false;
  e.layout.regions = [];
  assert.equal(needsRenderWarning(e), true);
});

test('editor UI state is session-local, ripple defaults off and editable targets suppress shortcuts', () => {
  const store = createEditorStore();
  store.getState().select('a');
  assert.equal(createEditorStore().getState().selectedId, null);
  assert.equal(store.getState().ripple, false);
  assert.equal(wantsShortcut({ isContentEditable: true }), false);
  for (const tag of ['input', 'textarea', 'select']) {
    assert.equal(wantsShortcut({ closest: selector => selector.split(',').includes(tag) }), false);
  }
  assert.equal(wantsShortcut({ closest: () => null }), true);
});

test('edited timeline duration updates on trim, extend, split, delete, undo, redo, and clamps playhead', () => {
  const base = {
    version: 1, id: 'edit', duration: 14, fps: 30, resolution: [1080, 1920],
    tracks: [
      { type: 'video', id: 'v', items: [{ id: 'clip', assetId: 'movie', start: 0, duration: 14, in: 0, out: 14, speed: 1 }] },
      { type: 'audio', id: 's', items: [] },
    ],
    assets: [{ id: 'movie', path: 'video:source', kind: 'video', duration: 14 }], captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { width: 1080, height: 1920, format: 'mp4', fps: 30, bitrate: null },
  };
  const store = createEditorStore(base);
  store.getState().seek(12);
  store.setState({ playing: true });

  // Trim 14s clip down to 8s -> duration updates to 8s, playhead clamps to 8s, playing stops
  const trimmed = editTimeline(store.getState().edl, { id: 'clip', type: 'right', time: 8 }).edl;
  assert.equal(trimmed.duration, 8);
  store.getState().change(trimmed);
  assert.equal(store.getState().edl.duration, 8);
  assert.equal(store.getState().playhead, 8);
  assert.equal(store.getState().playing, false);

  // Extending right edge back out to 11s within 14s source succeeds and updates duration to 11s
  const extended = editTimeline(store.getState().edl, { id: 'clip', type: 'right', time: 11 }).edl;
  assert.equal(extended.duration, 11);
  store.getState().change(extended);

  // Split at 5s keeps duration 11s; deleting second half shrinks duration to 5s
  const split = editTimeline(store.getState().edl, { id: 'clip', type: 'split', time: 5, rightId: 'clip2' }).edl;
  assert.equal(split.duration, 11);
  store.getState().change(split);
  const deletedRight = editTimeline(store.getState().edl, { id: 'clip2', type: 'delete' }).edl;
  assert.equal(deletedRight.duration, 5);
  store.getState().change(deletedRight);

  // Undo / redo restore exact durations
  store.getState().history('undo');
  assert.equal(store.getState().edl.duration, 11);
  store.getState().history('redo');
  assert.equal(store.getState().edl.duration, 5);
});

test('Phase 1B timing curves, keyframe interpolation, downstream reflow, and previewChange single undo', async () => {
  const {
    compileClipTiming,
    outputOffsetToSourceOffset,
    sourceOffsetToOutputOffset,
    sliceSpeedCurve,
  } = await import('../../shared/edl/timing.mjs');
  const {
    evaluateClipTransform,
    sliceClipKeyframes,
    scaleKeyframesToDuration,
  } = await import('../../shared/edl/keyframes.mjs');
  const { activeItems } = await import('../src/components/editor/preview.js');

  // 1. Curve quadrature error bound & bidirectional time round-trip
  const curveClip = {
    start: 0, in: 0, out: 4, speed: 1, duration: 4,
    speedCurve: { ease: 'easeInOut', points: [{ t: 0, v: 0.5 }, { t: 2, v: 4 }, { t: 4, v: 0.5 }] },
  };
  const compiled = compileClipTiming(curveClip);
  curveClip.duration = compiled.duration;
  assert.ok(compiled.maxApproximationErrorSec <= 0.05, `excess quadrature error: ${compiled.maxApproximationErrorSec}`);
  for (const frac of [0.1, 0.35, 0.7, 0.9]) {
    const outT = compiled.duration * frac;
    const { srcOffset } = outputOffsetToSourceOffset(curveClip, outT);
    const back = sourceOffsetToOutputOffset(curveClip, srcOffset);
    assert.ok(Math.abs(back - outT) < 1e-4, `roundtrip mismatch: ${outT} vs ${back}`);
  }

  // 2. Speed curve slicing & keyframe slicing + rescaling
  const slicedCurve = sliceSpeedCurve(curveClip, 1, 3);
  assert.equal(slicedCurve.points[0].t, 0);
  assert.equal(slicedCurve.points.at(-1).t, 2);

  const kfSet = {
    scale: [{ t: 0, v: 1, ease: 'linear' }, { t: 2, v: 2, ease: 'easeInOut' }, { t: 4, v: 1 }],
    opacity: [{ t: 0, v: 1, ease: 'linear' }, { t: 4, v: 0 }],
  };
  const evalMid = evaluateClipTransform({ keyframes: kfSet }, 2);
  assert.equal(evalMid.scale, 2);
  assert.equal(evalMid.opacity, 0.5);

  const kfHalf = sliceClipKeyframes(kfSet, 1, 3);
  assert.equal(kfHalf.scale[0].v, 1.5);
  assert.equal(kfHalf.scale.at(-1).t, 2);
  const kfScaled = scaleKeyframesToDuration(kfSet, 4, 2);
  assert.equal(kfScaled.scale[1].t, 1);

  // 3. Downstream non-overlap reflow & needsRenderWarning allowance
  const base = {
    version: 1, id: 'edit', duration: 10, fps: 30, resolution: [1080, 1920],
    tracks: [
      {
        type: 'video', id: 'v',
        items: [
          { id: 'c1', assetId: 'movie', start: 0, duration: 4, in: 0, out: 4, speed: 1 },
          { id: 'c2', assetId: 'movie', start: 5, duration: 4, in: 4, out: 8, speed: 1 },
        ],
      },
      { type: 'audio', id: 's', items: [] },
    ],
    assets: [{ id: 'movie', path: 'video:source', kind: 'video', duration: 20 }], captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { width: 1080, height: 1920, format: 'mp4', fps: 30, bitrate: null },
  };
  const slowed = editTimeline(base, { id: 'c1', type: 'speed', speed: 0.5 }).edl;
  assert.equal(slowed.tracks[0].items[0].duration, 8);
  assert.ok(slowed.tracks[0].items[1].start >= 8);
  assert.equal(slowed.duration, 12);

  // Single sped/keyframed/curved clip stays renderable cleanly
  const singleRenderable = editTimeline({
    ...base,
    duration: 4,
    tracks: [{ ...base.tracks[0], items: [{ ...base.tracks[0].items[0] }] }, base.tracks[1]],
  }, { id: 'c1', type: 'speed', speed: 2 }).edl;
  const withKf = editTimeline(singleRenderable, {
    id: 'c1', type: 'keyframes', keyframes: { scale: [{ t: 0, v: 1, ease: 'easeOut' }, { t: 2, v: 2 }] },
  }).edl;
  assert.equal(needsRenderWarning(withKf), false);
  const active = activeItems(withKf, 1);
  assert.equal(active[0].instantSpeed, 2);
  assert.equal(active[0].sourceTime, 2);
  assert.ok(active[0].transform.scale > 1.5);

  // 4. previewChange commits only 1 undo step on final change()
  const store = createEditorStore(base);
  store.getState().previewChange(slowed);
  store.getState().previewChange(singleRenderable);
  assert.equal(store.getState().past.length, 0);
  store.getState().change(withKf);
  assert.equal(store.getState().past.length, 1);
  store.getState().history('undo');
  assert.equal(store.getState().edl.duration, 10);
});
