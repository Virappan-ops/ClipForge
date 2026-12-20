import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createVideoMediaApi } from '../src/services/videoStream.js';
import {
  MAX_CANVAS_WIDTH_PX,
  MAX_CLIENT_FILMSTRIP_FRAMES,
  MAX_CLIENT_WAVEFORM_BUCKETS,
  quantizeFilmstripWindow,
  quantizeWaveformRequest,
  visibleClipWindow,
} from '../src/components/editor/timelineMedia.js';

test('videoMediaApi issues, renews, revokes tickets and requests bounded waveform/filmstrip slices cleanly', async () => {
  const calls = [];
  const api = createVideoMediaApi({
    origin: 'http://localhost:4000',
    fetchImpl: async (url, options) => {
      calls.push({ path: url.pathname, search: url.search, method: options.method, auth: options.headers.Authorization, body: options.body });
      if (url.pathname.endsWith('/revoke')) return new globalThis.Response(null, { status: 204 });
      return globalThis.Response.json({ ticket: 'opaque-43-char-ticket-value-0123456789abcdef', expiresIn: 300 });
    },
  });

  const issued = await api.issueStreamTicket('vid1', 'jwt-tok');
  assert.equal(issued.expiresIn, 300);
  const url = api.streamUrl('vid1', issued.ticket);
  assert.match(url, /^http:\/\/localhost:4000\/api\/videos\/vid1\/stream\?ticket=opaque-/);
  assert.ok(!url.includes('jwt-tok'));

  await api.renewStreamTicket('vid1', 'jwt-tok', issued.ticket);
  await api.waveform('vid1', 'jwt-tok', { start: 10, end: 50, buckets: 300 });
  await api.filmstrip('vid1', 'jwt-tok', { start: 10, end: 50, count: 12 });
  await api.revokeStreamTicket('vid1', 'jwt-tok', issued.ticket);

  assert.equal(calls.length, 5);
  assert.equal(calls[2].path, '/api/videos/vid1/waveform');
  assert.equal(calls[2].search, '?start=10&end=50&buckets=300');
  assert.equal(calls[3].path, '/api/videos/vid1/filmstrip');
  assert.equal(calls[3].search, '?start=10&end=50&count=12');
});

test('timelineMedia enforces viewport culling, quantized filmstrip/waveform caps, and 2048px max canvas width on 50-min clips', () => {
  const longClip = { id: 'c1', assetId: 'source', start: 0, duration: 3000, in: 0, out: 3000 };
  assert.equal(visibleClipWindow(longClip, 3100, 3200), null);

  const win = visibleClipWindow(longClip, 1200, 1215);
  assert.equal(win.visStart, 1200);
  assert.equal(win.visEnd, 1215);
  assert.equal(win.srcStart, 1200);
  assert.equal(win.srcEnd, 1215);

  // Even at max 512 px/s zoom across a 50-minute clip, request caps are never exceeded
  const stripReq = quantizeFilmstripWindow(win.srcStart, win.srcEnd, 3000, 5000);
  assert.ok(stripReq.count >= 2 && stripReq.count <= MAX_CLIENT_FILMSTRIP_FRAMES);
  assert.ok(stripReq.start <= win.srcStart && stripReq.end >= win.srcEnd);

  const waveReq = quantizeWaveformRequest(win.srcStart, win.srcEnd, 3000, 20000);
  assert.ok(waveReq.buckets >= 24 && waveReq.buckets <= MAX_CLIENT_WAVEFORM_BUCKETS);
  assert.equal(MAX_CANVAS_WIDTH_PX, 2048);
});

test('Timeline.jsx and Preview.jsx SSR-render cleanly with filmstrip/waveform overlay and streaming media hooks', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const { default: Timeline } = await vite.ssrLoadModule('/src/components/editor/Timeline.jsx');
    const { default: Preview } = await vite.ssrLoadModule('/src/components/editor/Preview.jsx');
    const { createEditorStore } = await vite.ssrLoadModule('/src/store/editor.js');

    const edl = {
      version: 1,
      id: 'edl1',
      fps: 30,
      resolution: [1080, 1920],
      duration: 20,
      assets: [{ id: 'source', kind: 'video', path: 'video:' + 'a'.repeat(24), duration: 30 }],
      tracks: [
        { id: 'v1', type: 'video', items: [{ id: 'clip1', assetId: 'source', start: 0, duration: 10, in: 2, out: 12 }] },
        { id: 'a1', type: 'audio', items: [] },
        { id: 't1', type: 'text', items: [] },
      ],
      captions: null,
      layout: { preset: 'gameplay_full', regions: [{ src: 'game', srcRect: 'centerCrop', dstRect: [0, 0, 1080, 1920], shape: 'rect', border: 0 }] },
      export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
    };
    const store = createEditorStore(edl);
    const ui = store.getState();

    const tlHtml = renderToStaticMarkup(createElement(Timeline, { edl, onChange: () => {}, store }));
    assert.match(tlHtml, /timeline-clip-media/);
    assert.match(tlHtml, /timeline-waveform/);

    const pvHtml = renderToStaticMarkup(createElement(Preview, { store, ui, token: 'tok' }));
    assert.match(pvHtml, /Loading proxy…/);
    assert.match(pvHtml, /Edited duration 20\.00 s/);

    // Verify scheduleFilmstripFetch serializes same-owner calls, skips aborted queued items, and retries 429 boundedly
    const { scheduleFilmstripFetch } = await vite.ssrLoadModule('/src/hooks/useTimelineMedia.js');
    let concurrent = 0;
    let maxConcurrent = 0;
    const order = [];
    const runTask = (name, delayMs = 20) => async () => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await new Promise((r) => globalThis.setTimeout(r, delayMs));
      order.push(name);
      concurrent -= 1;
      return name;
    };
    const cSkip = new globalThis.AbortController();
    const p1 = scheduleFilmstripFetch('u1:t1', runTask('first'));
    const pSkip = scheduleFilmstripFetch('u1:t1', runTask('skipped'), cSkip.signal).catch((e) => e.name);
    const p2 = scheduleFilmstripFetch('u1:t1', runTask('second'));
    cSkip.abort();
    assert.deepEqual(await Promise.all([p1, pSkip, p2]), ['first', 'AbortError', 'second']);
    assert.equal(maxConcurrent, 1);
    assert.deepEqual(order, ['first', 'second']);

    let busyAttempts = 0;
    const recovered = await scheduleFilmstripFetch('u1:t1', async () => {
      busyAttempts += 1;
      if (busyAttempts < 2) {
        const err = new Error('busy');
        err.status = 429;
        throw err;
      }
      return 'ok';
    });
    assert.equal(recovered, 'ok');
    assert.equal(busyAttempts, 2);
  } finally {
    await vite.close();
  }
});
