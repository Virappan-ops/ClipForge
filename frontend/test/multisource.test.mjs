import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { URL } from 'node:url';
import { createServer } from 'vite';
import layouts from '../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import { captionCues } from '../../shared/edl/captions.mjs';
import {
  MAX_VIDEO_ASSETS,
  addVideoAssetClip,
  editTimeline,
  needsRenderWarning,
  removeUnusedVideoAsset,
} from '../src/components/editor/timeline.js';
import { createEditorStore } from '../src/store/editor.js';

const vid1 = 'a'.repeat(24);
const vid2 = 'b'.repeat(24);
const vid3 = 'c'.repeat(24);

function makeBaseEdl() {
  return {
    version: 1,
    id: 'multi_edit_1',
    fps: 30,
    resolution: [1080, 1920],
    duration: 4,
    assets: [{ id: 'source', kind: 'video', path: 'video:' + vid1, duration: 4 }],
    tracks: [
      {
        id: 'v1',
        type: 'video',
        volume: 1,
        muted: false,
        solo: false,
        items: [{ id: 'vc1', assetId: 'source', start: 0, duration: 4, in: 0, out: 4, speed: 1 }],
      },
      { id: 'a1', type: 'audio', name: 'Audio 1', volume: 1, muted: false, solo: false, items: [] },
      { id: 't1', type: 'text', items: [] },
    ],
    captions: { source: 'transcript', presetId: 'classic-v1', offset: 0, enabled: true },
    layout: { preset: 'gameplay_full', regions: layouts.gameplay_full },
    export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
  };
}

test('addVideoAssetClip appends secondary owned videos, preserves assets[0], enforces MAX_VIDEO_ASSETS=12 and passes needsRenderWarning', () => {
  let edl = makeBaseEdl();
  const v2 = { _id: vid2, title: 'Camera B', status: 'ready', meta: { duration: 3 } };
  const v3 = { _id: vid3, title: 'Camera C', status: 'ready', meta: { duration: 2.5 } };

  const add2 = addVideoAssetClip(edl, v2, { start: 4 });
  assert.ok(add2.edl);
  edl = add2.edl;
  const add3 = addVideoAssetClip(edl, v3, { start: 7 });
  assert.ok(add3.edl);
  edl = add3.edl;

  assert.equal(edl.assets.length, 3);
  assert.equal(edl.assets[0].path, 'video:' + vid1);
  assert.equal(edl.duration, 9.5);
  assert.equal(needsRenderWarning(edl), false);

  // Reject unready video
  const badStatus = addVideoAssetClip(edl, { _id: 'd'.repeat(24), status: 'processing', meta: { duration: 2 } });
  assert.match(badStatus.error, /finish processing/i);

  // Reject > MAX_VIDEO_ASSETS (12)
  let capped = edl;
  for (let i = 4; i <= MAX_VIDEO_ASSETS; i++) {
    const hexId = i.toString(16).padStart(24, 'e');
    const r = addVideoAssetClip(capped, { _id: hexId, status: 'ready', meta: { duration: 1 } });
    assert.ok(r.edl, r.error);
    capped = r.edl;
  }
  const overCap = addVideoAssetClip(capped, { _id: 'f'.repeat(24), status: 'ready', meta: { duration: 1 } });
  assert.match(overCap.error, /Maximum 12/i);

  // Deleting clip keeps asset until explicitly unlinked; cannot unlink primary or used asset
  assert.match(removeUnusedVideoAsset(edl, edl.assets[0].id).error, /primary/i);
  assert.match(removeUnusedVideoAsset(edl, add2.clip.assetId).error, /Remove timeline clips/i);
  const afterDel = editTimeline(edl, { id: add2.clip.id, type: 'delete' });
  assert.ok(afterDel.edl);
  assert.equal(afterDel.edl.assets.length, 3);
  const unlinked = removeUnusedVideoAsset(afterDel.edl, add2.clip.assetId);
  assert.ok(unlinked.edl);
  assert.equal(unlinked.edl.assets.length, 2);
});

test('multi-source split/speed/color/reorder/undo preserve per-clip assetId and captionCues isolates primary video transcript', () => {
  let edl = makeBaseEdl();
  const add2 = addVideoAssetClip(edl, { _id: vid2, title: 'Secondary', status: 'ready', meta: { duration: 4 } }, { start: 4 });
  edl = add2.edl;
  const secAssetId = add2.clip.assetId;

  const store = createEditorStore(edl);
  const splitRes = editTimeline(store.getState().edl, {
    id: add2.clip.id,
    type: 'split',
    time: 6,
    rightId: 'sec_right',
  });
  assert.ok(splitRes.edl);
  store.getState().change(splitRes.edl);
  const right = store.getState().edl.tracks[0].items.find(i => i.id === 'sec_right');
  assert.equal(right.assetId, secAssetId);

  const speedRes = editTimeline(store.getState().edl, { id: 'sec_right', type: 'speed', speed: 2 });
  assert.ok(speedRes.edl);
  store.getState().change(speedRes.edl);
  assert.equal(store.getState().edl.tracks[0].items.find(i => i.id === 'sec_right').assetId, secAssetId);

  store.getState().history('undo');
  assert.equal(store.getState().edl.tracks[0].items.find(i => i.id === 'sec_right').duration, 2);
  store.getState().history('undo');
  assert.equal(store.getState().edl.tracks[0].items.find(i => i.id === 'sec_right'), undefined);

  // Caption isolation: words from primary video transcript [0..4] appear on primary clip [0..4], NOT secondary clip [4..8]
  const words = [
    { key: '1:0', w: 'Primary', s: 0.5, e: 1.5 },
    { key: '2:0', w: 'Leak', s: 5.0, e: 6.0 },
  ];
  const cues = captionCues(edl, words, { primaryVideoId: vid1 });
  assert.equal(cues.length, 1);
  assert.equal(cues[0].words[0].w, 'Primary');
});

test('MediaLibraryPanel, Timeline and Preview SSR-render cleanly with multi-source EDL', async () => {
  const vite = await createServer({
    root: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const [{ default: MediaLibraryPanel }, { default: Timeline }, { default: Preview }] = await Promise.all([
      vite.ssrLoadModule('/src/components/editor/MediaLibraryPanel.jsx'),
      vite.ssrLoadModule('/src/components/editor/Timeline.jsx'),
      vite.ssrLoadModule('/src/components/editor/Preview.jsx'),
    ]);

    let edl = makeBaseEdl();
    edl = addVideoAssetClip(edl, { _id: vid2, title: 'Second Source', status: 'ready', meta: { duration: 3 } }, { start: 4 }).edl;
    const store = createEditorStore(edl);
    const ui = store.getState();

    const libHtml = renderToStaticMarkup(
      createElement(MediaLibraryPanel, { token: '', edl, playhead: 0, onChange: () => {}, locked: false }),
    );
    assert.match(libHtml, /Video Media Library/);
    assert.match(libHtml, /Import Video/);
    assert.match(libHtml, /2\/12 sources in project/);

    const tlHtml = renderToStaticMarkup(
      createElement(Timeline, { edl, onChange: () => {}, store }),
    );
    assert.match(tlHtml, /\+ Effect track/);

    const prevHtml = renderToStaticMarkup(
      createElement(Preview, { store, ui, token: '' }),
    );
    assert.match(prevHtml, /Edited duration 7\.00 s/);
  } finally {
    await vite.close();
  }
});

test('uploadVideoWithProgress sends bearer header, credentials and emits upload progress', async () => {
  const { uploadVideoWithProgress } = await import('../src/services/videos.js');
  const prevXhr = globalThis.XMLHttpRequest;
  let capturedAuth = '';
  let capturedWithCreds = false;
  let reportedPct = -1;

  globalThis.XMLHttpRequest = class FakeXhr {
    constructor() {
      this.upload = {};
    }
    open(_method, url) { this.url = url; }
    setRequestHeader(k, v) { if (k === 'Authorization') capturedAuth = v; }
    send() {
      capturedWithCreds = this.withCredentials;
      this.upload.onprogress?.({ lengthComputable: true, loaded: 50, total: 100 });
      this.status = 201;
      this.responseText = JSON.stringify({ _id: vid2, status: 'processing' });
      this.onload?.();
    }
  };

  try {
    const file = new globalThis.Blob(['dummy'], { type: 'video/mp4' });
    const created = await uploadVideoWithProgress('tok123', { title: 'Test', game: 'gta6', type: 'self-recorded' }, file, (p) => {
      reportedPct = p;
    });
    assert.equal(capturedAuth, 'Bearer tok123');
    assert.equal(capturedWithCreds, true);
    assert.equal(reportedPct, 100);
    assert.equal(created._id, vid2);
  } finally {
    globalThis.XMLHttpRequest = prevXhr;
  }
});
