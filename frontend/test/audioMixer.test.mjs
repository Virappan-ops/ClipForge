import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath, URL } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createServer } from 'vite';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import {
  AUDIO_DB_FLOOR,
  clipEmitsAudio,
  computeTrackAudibility,
  dbToGain,
  evaluateClipFade,
  evaluateClipGain,
  gainToDb,
} from '../../shared/edl/audio.mjs';
import {
  addAudioAssetClip,
  addAudioTrack,
  dragClip,
  editTimeline,
  extractAudioFromClip,
  needsRenderWarning,
  removeAudioTrack,
  toggleClipLink,
  updateTrackAudio,
} from '../src/components/editor/timeline.js';
import { activeItems, assetIdFromPath, mediaRef, videoId } from '../src/components/editor/preview.js';

function makeEdl() {
  return {
    version: 1,
    id: 'edit1',
    fps: 30,
    resolution: [1080, 1920],
    duration: 10,
    assets: [{ id: 'source', kind: 'video', path: 'video:' + 'a'.repeat(24), duration: 20 }],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [{
          id: 'vclip',
          assetId: 'source',
          start: 0,
          duration: 10,
          in: 0,
          out: 10,
          speed: 1,
          volume: 1.5,
          fadeIn: 1,
          fadeOut: 1,
          keyframes: { volume: [{ t: 0, v: 0.5, ease: 'linear' }, { t: 5, v: 2 }] },
        }],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: null,
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { width: 1080, height: 1920, format: 'mp4', fps: 30, bitrate: null },
  };
}

test('audio math helpers: dB conversion, track solo/mute resolution, fades and clip gain', () => {
  assert.equal(dbToGain(AUDIO_DB_FLOOR), 0);
  assert.equal(dbToGain(0), 1);
  assert.ok(Math.abs(dbToGain(-6) - 0.501187) < 1e-4);
  assert.equal(gainToDb(0), AUDIO_DB_FLOOR);
  assert.ok(Math.abs(gainToDb(2) - 6.0206) < 1e-3);

  const { anySolo, map } = computeTrackAudibility([
    { id: 'v1', type: 'video', muted: false, solo: false },
    { id: 'a1', type: 'audio', muted: false, solo: true },
    { id: 'a2', type: 'audio', muted: true, solo: true },
  ]);
  assert.equal(anySolo, true);
  assert.equal(map.get('v1'), false);
  assert.equal(map.get('a1'), true);
  assert.equal(map.get('a2'), false);

  const faded = { duration: 4, fadeIn: 1, fadeOut: 1 };
  assert.equal(evaluateClipFade(faded, 0), 0);
  assert.equal(evaluateClipFade(faded, 0.5), 0.5);
  assert.equal(evaluateClipFade(faded, 2), 1);
  assert.equal(evaluateClipFade(faded, 3.5), 0.5);

  assert.equal(clipEmitsAudio({ type: 'video' }, { audioDetached: true }), false);
  assert.equal(evaluateClipGain({ duration: 4, volume: 2 }, { type: 'audio', volume: 1.5 }, true, 2), 3);
  assert.equal(evaluateClipGain({ duration: 4, muted: true, volume: 2 }, { type: 'audio', volume: 1.5 }, true, 2), 0);
});

test('extractAudioFromClip detaches audio without duplication and supports link/unlink + linked split/move', () => {
  const base = makeEdl();
  const ext = extractAudioFromClip(base, 'vclip', 'ac1');
  assert.ok(ext.edl);
  assert.ok(!ext.error);
  const vClip = ext.edl.tracks[0].items[0];
  const aClip = ext.edl.tracks[1].items[0];
  assert.equal(vClip.audioDetached, true);
  assert.equal(vClip.volume, 1);
  assert.equal(vClip.fadeIn, 0);
  assert.equal(vClip.keyframes?.volume, undefined);
  assert.equal(aClip.detachedFromId, 'vclip');
  assert.equal(aClip.volume, 1.5);
  assert.equal(aClip.fadeIn, 1);
  assert.equal(aClip.keyframes.volume.length, 2);

  // Re-extracting from detached video clip is rejected
  assert.ok(extractAudioFromClip(ext.edl, 'vclip', 'ac2').error);

  // Linked editing moves & splits both halves simultaneously
  const linked = toggleClipLink(ext.edl, 'vclip', 'grp1');
  assert.equal(linked.linked, true);
  const moved = dragClip(linked.edl, 'vclip', 2, 2);
  assert.equal(moved.edl.tracks[0].items[0].start, 2);
  assert.equal(moved.edl.tracks[1].items[0].start, 2);

  const split = editTimeline(moved.edl, { id: 'vclip', type: 'split', time: 6, rightId: 'vclip2' });
  assert.equal(split.edl.tracks[0].items.length, 2);
  assert.equal(split.edl.tracks[1].items.length, 2);
  assert.notEqual(split.edl.tracks[0].items[0].linkGroupId, split.edl.tracks[0].items[1].linkGroupId);

  // Unlink allows moving audio clip independently
  const unlinked = toggleClipLink(split.edl, 'ac1');
  assert.equal(unlinked.linked, false);
  const movedAudio = editTimeline(unlinked.edl, { id: 'ac1', type: 'audio', time: 0.5 });
  assert.equal(movedAudio.edl.tracks[0].items[0].start, 2);
  assert.equal(movedAudio.edl.tracks[1].items[0].start, 0.5);
});

test('multi-track audio management, cross-track drag, asset insertion, and audio controls enforce invariants', () => {
  let edl = makeEdl();
  const added = addAudioTrack(edl);
  assert.equal(added.track.id, 'a2');
  edl = added.edl;

  const assetDoc = {
    _id: 'b'.repeat(24),
    kind: 'audio',
    title: 'Synth Pad',
    meta: { duration: 4 },
  };
  const ins1 = addAudioAssetClip(edl, assetDoc, { start: 1, trackId: 'a1', clipId: 'bgm1' });
  assert.ok(ins1.edl);
  edl = ins1.edl;
  assert.equal(edl.assets.length, 2);
  assert.equal(needsRenderWarning(edl), false);

  // Dragging bgm1 from a1 to a2 preserves non-overlapping layout and updates duration if extended
  const movedTrack = dragClip(edl, 'bgm1', 8, 8, 'a2');
  assert.equal(movedTrack.edl.tracks[1].items.length, 0);
  assert.equal(movedTrack.edl.tracks[2].items.length, 1);
  assert.equal(movedTrack.edl.tracks[2].items[0].start, 8);
  assert.equal(movedTrack.edl.duration, 12);

  // Non-empty track cannot be deleted, empty audio track can be deleted
  assert.ok(removeAudioTrack(movedTrack.edl, 'a2').error);
  const removed = removeAudioTrack(movedTrack.edl, 'a1');
  assert.equal(removed.edl.tracks.filter(t => t.type === 'audio').length, 1);
  assert.ok(removeAudioTrack(removed.edl, 'a2').error);

  // Mixer track mute/solo/volume bounds
  const mutedTrack = updateTrackAudio(movedTrack.edl, { trackId: 'a2', muted: true, volume: 2.5 });
  assert.equal(mutedTrack.edl.tracks[2].muted, true);
  assert.equal(mutedTrack.edl.tracks[2].volume, 2.5);
  assert.ok(updateTrackAudio(movedTrack.edl, { trackId: 'a2', volume: 5 }).error);

  // Audio volume keyframe & fade updates + trim slicing
  const volKf = editTimeline(movedTrack.edl, {
    id: 'bgm1',
    type: 'keyframes',
    keyframes: { volume: [{ t: 0, v: 0.5, ease: 'linear' }, { t: 4, v: 3 }] },
  });
  const faded = editTimeline(volKf.edl, { id: 'bgm1', type: 'audio', fadeIn: 1, fadeOut: 1 });
  const trimmed = editTimeline(faded.edl, { id: 'bgm1', type: 'right', time: 10 });
  assert.equal(trimmed.edl.tracks[2].items[0].fadeOut, 1);
  assert.equal(trimmed.edl.tracks[2].items[0].keyframes.volume.at(-1).t, 2);
});

test('preview mediaRef and activeItems compute per-layer gain and resourceType accurately', () => {
  const edl = makeEdl();
  const assetDoc = { _id: 'f'.repeat(24), kind: 'sfx', title: 'Impact', meta: { duration: 3 } };
  const added = addAudioAssetClip(edl, assetDoc, { start: 1, clipId: 'sfx1' }).edl;
  const muted = updateTrackAudio(added, { trackId: 'v1', muted: true }).edl;
  const active = activeItems(muted, 2);
  const vLayer = active.find(l => l.item.id === 'vclip');
  const sfxLayer = active.find(l => l.item.id === 'sfx1');

  assert.equal(videoId(edl.assets[0]), 'a'.repeat(24));
  assert.equal(assetIdFromPath(added.assets[1]), 'f'.repeat(24));
  assert.deepEqual(mediaRef(edl.assets[0]), { id: 'a'.repeat(24), resourceType: 'video' });
  assert.deepEqual(mediaRef(added.assets[1]), { id: 'f'.repeat(24), resourceType: 'asset' });
  assert.equal(vLayer.gain, 0);
  assert.equal(sfxLayer.gain, 1);
  assert.deepEqual(sfxLayer.resourceRef, { id: 'f'.repeat(24), resourceType: 'asset' });
});

test('AudioLibraryPanel, ClipInspector, Preview, ExportDialog, and Timeline SSR-render cleanly with re-edit and hide/delete controls', async () => {
  const edl = makeEdl();
  const ext = extractAudioFromClip(edl, 'vclip', 'ac1').edl;
  const assetDoc = { _id: 'e'.repeat(24), kind: 'audio', title: 'Track BGM', meta: { duration: 6 } };
  const multi = addAudioAssetClip(ext, assetDoc, { start: 0, clipId: 'bgm1' }).edl;
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const { default: AudioLibraryPanel } = await vite.ssrLoadModule('/src/components/editor/AudioLibraryPanel.jsx');
    const { default: ClipInspector } = await vite.ssrLoadModule('/src/components/editor/ClipInspector.jsx');
    const { default: ExportDialog } = await vite.ssrLoadModule('/src/components/editor/ExportDialog.jsx');
    const { default: Preview } = await vite.ssrLoadModule('/src/components/editor/Preview.jsx');
    const { default: Timeline } = await vite.ssrLoadModule('/src/components/editor/Timeline.jsx');
    const { createEditorStore: createSsrStore } = await vite.ssrLoadModule('/src/store/editor.js');
    const { editApi } = await vite.ssrLoadModule('/src/services/edits.js');

    const store = createSsrStore(multi);
    store.setState({ selectedId: 'ac1' });
    const ui = store.getState();

    const libHtml = renderToStaticMarkup(createElement(AudioLibraryPanel, {
      token: '',
      edl: multi,
      playhead: 0,
      onChange: () => {},
      locked: false,
    }));
    assert.match(libHtml, /Audio library/);

    const inspHtml = renderToStaticMarkup(createElement(ClipInspector, {
      edl: multi,
      ui,
      store,
      locked: false,
    }));
    assert.match(inspHtml, /Clip controls · ac1/);
    assert.match(inspHtml, /Audio/);
    assert.doesNotMatch(inspHtml, /Transform &amp; Keyframes/);

    const tlHtml = renderToStaticMarkup(createElement(Timeline, { edl: multi, onChange: () => {}, store }));
    assert.match(tlHtml, /\+ Audio track/);
    assert.match(tlHtml, /\(Audio detached\)/);

    const prevHtml = renderToStaticMarkup(createElement(Preview, { store, ui, token: 'tok' }));
    assert.match(prevHtml, /Master audio meter/);
    assert.doesNotMatch(prevHtml, /Preview unavailable/);

    const expClient = new QueryClient();
    const expHtml = renderToStaticMarkup(createElement(QueryClientProvider, { client: expClient }, createElement(ExportDialog, {
      id: 'edit1',
      token: '',
      store,
      ui,
      caption: { cues: [], loading: false, matched: false },
      onReEdit: () => {},
    })));
    assert.match(expHtml, /Export MP4/);
    assert.equal(typeof editApi('edit1', 'tok').reEdit, 'function');
  } finally {
    await vite.close();
  }
});

test('assets service calls /api/assets with includeHidden, hide, and restore endpoints cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', headers: init?.headers });
    return new globalThis.Response(JSON.stringify({ assets: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const { listAudioAssets, hideAudioAsset, restoreAudioAsset } = await import('../src/services/assets.js');
    await listAudioAssets('tok1', { includeHidden: true });
    await hideAudioAsset('tok1', 'a'.repeat(24));
    await restoreAudioAsset('tok1', 'a'.repeat(24));
    assert.match(calls[0].url, /\/api\/assets\?includeHidden=1$/);
    assert.match(calls[1].url, /\/api\/assets\/a{24}\/hide$/);
    assert.equal(calls[1].method, 'POST');
    assert.match(calls[2].url, /\/api\/assets\/a{24}\/restore$/);
    assert.equal(calls[2].method, 'POST');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
