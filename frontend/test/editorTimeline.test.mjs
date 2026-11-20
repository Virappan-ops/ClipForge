import assert from 'node:assert/strict';
import test from 'node:test';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import { editTimeline, needsRenderWarning, pixelsToSeconds, rulerTicks, snapTargets, snapTime, wantsShortcut } from '../src/components/editor/timeline.js';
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

test('text split introduces no asset fields and timed effects cannot be accidentally retrimmed', () => {
  const e = document();
  e.tracks[0] = { type: 'text', id: 't', items: [{ id: 'a', start: 1, duration: 4, text: 'Title', style: 'plain' }] };
  const halves = edit(e, 'split', 2, 'new').edl.tracks[0].items;
  assert.equal(halves[1].text, 'Title');
  assert.ok(halves.every(item => !('in' in item) && !('out' in item)));
  const media = document();
  media.tracks[0].items[0].fadeOut = 1;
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

test('renderer warning covers multi-item edits and unsupported features of a single clip', () => {
  const e = document();
  assert.equal(needsRenderWarning(e), true);
  e.tracks[1].items = [];
  const clip = e.tracks[0].items[0];
  Object.assign(clip, { start: 0, duration: 10, in: 0, out: 10, speed: 1 });
  assert.equal(needsRenderWarning(e), false);
  clip.volume = 0.5;
  assert.equal(needsRenderWarning(e), true);
  clip.volume = 1;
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
