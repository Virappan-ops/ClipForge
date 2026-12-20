import assert from 'node:assert/strict';
import test from 'node:test';
import { analysisIsActive, buildAnalysisPayload, nextTranscriptPage, runPollInterval, seekVideo } from '../src/hooks/useAiStudio.js';
import { createAiStudioApi } from '../src/services/aiStudio.js';

const { AbortController, ReadableStream, Response } = globalThis;

test('AI Studio retries the failed run and applies Moment states using existing REST shapes', async () => {
  const commands = [];
  const api = createAiStudioApi({ origin: 'http://localhost:4000', fetchImpl: async (url, init) => {
    commands.push([url.pathname, init.method, JSON.parse(init.body), init.headers.Authorization]);
    return Response.json(url.pathname.endsWith('/analyze')
      ? { analysis: { id: 'run-id', status: 'queued' } } : { moment: { _id: 'moment-id', state: 'confirmed' } });
  } });
  assert.equal((await api.start('video-id', 'fake', { retryRunId: 'run-id' })).analysis.status, 'queued');
  assert.equal((await api.updateMoment('moment-id', 'fake', 'confirmed')).moment.state, 'confirmed');
  assert.deepEqual(commands, [
    ['/api/videos/video-id/analyze', 'POST', { retryRunId: 'run-id' }, 'Bearer fake'],
    ['/api/moments/moment-id', 'PATCH', { state: 'confirmed' }, 'Bearer fake'],
  ]);
});

test('AI Studio fetches an under-limit private proxy as a Blob with the bearer in a header', async () => {
  const signal = new AbortController().signal;
  const api = createAiStudioApi({ fetchImpl: async (url, init) => {
    assert.equal(url.pathname, '/api/videos/video-id/stream');
    assert.equal(url.search, '');
    assert.equal(init.signal, signal);
    assert.equal(init.headers.Authorization, 'Bearer fake');
    assert.equal(init.redirect, 'error');
    return new Response('proxy', { headers: { 'Content-Type': 'video/mp4', 'Content-Length': '5' } });
  } });
  const blob = await api.proxy('video-id', 'fake', signal);
  assert.equal(blob.type, 'video/mp4');
  assert.equal(await blob.text(), 'proxy');
});

function proxyFixture(contentLength) {
  const state = { pulls: 0, cancelled: false };
  const chunk = new Uint8Array(1024 * 1024);
  const body = new ReadableStream({
    pull(controller) {
      state.pulls += 1;
      if (state.pulls <= 130) controller.enqueue(chunk);
      else controller.close();
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  const headers = { 'Content-Type': 'video/mp4' };
  if (contentLength !== undefined) headers['Content-Length'] = contentLength;
  const api = createAiStudioApi({ fetchImpl: async () => new Response(body, { headers }) });
  return { state, api };
}

test('AI Studio cancels a declared proxy over 128 MiB before the first body read', async () => {
  const { api, state } = proxyFixture(String(128 * 1024 * 1024 + 1));
  await assert.rejects(api.proxy('video-id', 'fake'), { message: 'Proxy too large for in-browser playback' });
  assert.deepEqual(state, { pulls: 0, cancelled: true });
});

for (const [label, length] of [['missing', undefined], ['understated', '1']]) {
  test(`AI Studio cancels an oversized proxy on the first excess chunk when Content-Length is ${label}`, async () => {
    const { api, state } = proxyFixture(length);
    await assert.rejects(api.proxy('video-id', 'fake'), { message: 'Proxy too large for in-browser playback' });
    assert.deepEqual(state, { pulls: 129, cancelled: true });
  });
}

test('AI Studio cancels the proxy reader when its request is aborted', async () => {
  const abort = new AbortController();
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array([1]));
      abort.abort();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const api = createAiStudioApi({ fetchImpl: async () => new Response(body) });
  await assert.rejects(api.proxy('video-id', 'fake', abort.signal), { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('AI Studio polls active runs and requests the next transcript page by run ID', async () => {
  for (const status of ['queued', 'processing', 'retrying', 'pending']) {
    assert.equal(analysisIsActive({ status }), true);
    assert.equal(runPollInterval({ state: { data: { analysis: { status } } } }), 2000);
  }
  assert.equal(runPollInterval({ state: { data: { analysis: { status: 'failed' } } } }), false);
  const api = createAiStudioApi({ fetchImpl: async (url) => {
    assert.equal(url.pathname, '/api/videos/v/transcript');
    assert.equal(url.searchParams.get('runId'), 'run-id');
    assert.equal(url.searchParams.get('page'), '2');
    return Response.json({ words: [{ w: 'test', s: 3, e: 4, c: 1 }], page: 2, hasMore: false });
  } });
  const page = nextTranscriptPage({ page: 1, hasMore: true });
  const result = await api.artifact('v', 'fake', 'transcript', 'run-id', undefined, page);
  assert.equal(nextTranscriptPage(result), undefined);
  const player = { readyState: 0, currentTime: 0, duration: 30 };
  seekVideo(player, result.words[0].s);
  assert.equal(player.currentTime, 0);
  player.readyState = 1;
  seekVideo(player, result.words[0].s);
  assert.equal(player.currentTime, 3);
});

test('AI Studio surfaces backend errors instead of treating them as empty results', async () => {
  const api = createAiStudioApi({ fetchImpl: async () => Response.json(
    { error: { message: 'Video deletion is in progress' } }, { status: 409 },
  ) });
  await assert.rejects(api.start('v', 'fake', {}), /Video deletion is in progress/);
});

test('AI Studio queries capabilities and builds standard vs enhanced payloads safely', async () => {
  const api = createAiStudioApi({
    fetchImpl: async (url, init) => {
      assert.equal(url.pathname, '/api/analysis/capabilities');
      assert.equal(init.method, 'GET');
      assert.equal(init.headers.Authorization, 'Bearer fake');
      return Response.json({
        enhancedAvailable: true,
        capabilities: { vision: { available: true }, rerank: { available: true } },
      });
    },
  });
  const caps = await api.capabilities('fake');
  assert.equal(caps.enhancedAvailable, true);
  assert.deepEqual(buildAnalysisPayload({ mode: 'standard', stage: '' }), { mode: 'standard' });
  assert.deepEqual(buildAnalysisPayload({ mode: 'standard', stage: 'vision' }), { mode: 'standard' });
  assert.deepEqual(buildAnalysisPayload({ mode: 'gemini' }), { mode: 'enhanced', provider: 'gemini' });
  assert.deepEqual(buildAnalysisPayload({ mode: 'enhanced', stage: '' }), { mode: 'enhanced', provider: 'ollama' });
  assert.deepEqual(buildAnalysisPayload({ mode: 'enhanced', stage: 'vision' }), { mode: 'enhanced', provider: 'ollama', stages: ['vision'] });
});

test('ManualEditButton eligibility and AnalysisProgress Gemini status SSR-render safely', async () => {
  const { fileURLToPath, URL } = await import('node:url');
  const { createServer } = await import('vite');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');

  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const { isManualEditEligible } = await vite.ssrLoadModule('/src/components/shorts/ManualEditButton.jsx');
    const { default: AnalysisProgress } = await vite.ssrLoadModule('/src/components/ai-studio/AnalysisProgress.jsx');
    const h = 'a'.repeat(64);
    const eligibleVideo = {
      _id: 'v1', status: 'uploaded', proxyPath: '/p.mp4', audioPath: '/a.wav',
      ingest: { source: { sha256: h }, thumbnailHash: h, proxyHash: h, audioHash: h },
    };
    assert.equal(isManualEditEligible(eligibleVideo, true), true);
    assert.equal(isManualEditEligible(eligibleVideo, false), false);
    assert.equal(isManualEditEligible({ ...eligibleVideo, status: 'deleting' }, true), false);
    assert.equal(isManualEditEligible({ ...eligibleVideo, proxyPath: '' }, true), false);
    assert.equal(isManualEditEligible({ ...eligibleVideo, ingest: { source: { sha256: h }, proxyHash: h } }, true), false);

    const html = renderToStaticMarkup(createElement(AnalysisProgress, {
      run: {
        id: 'run1',
        status: 'completed',
        mode: 'enhanced',
        provider: 'gemini',
        stages: [
          { name: 'vision', status: 'failed', error: 'Gemini HTTP 503: provider temporarily unavailable' },
          { name: 'score', status: 'completed' },
          { name: 'rerank', status: 'unavailable', error: 'Gemini HTTP 503: provider temporarily unavailable' },
        ],
      },
      active: false,
      ready: true,
      loading: false,
      mutation: {},
      start: () => {},
      capabilities: {
        enhancedAvailable: false,
        gemini: { status: 'available', model: 'gemini-3.5-flash', configuredModels: { model: 'gemini-3.5-flash' } },
        capabilities: { vision: { status: 'unavailable' }, rerank: { status: 'unavailable' } },
      },
    }));
    assert.match(html, /Enhanced — Gemini Cloud/);
    assert.match(html, /Gemini HTTP 503: provider temporarily unavailable/);
    assert.match(html, /Deterministic baseline preserved/);
    const props = {ready:true,active:false,loading:false,mutation:{},start:()=>{},capabilities:{
      defaultProvider:'gemini',engineReachable:true,ollamaReachable:false,enhancedAvailable:false,
      gemini:{status:'available',available:true},capabilities:{vision:{available:false},rerank:{available:false}},
    }};
    const unavailable = renderToStaticMarkup(createElement(AnalysisProgress,props));
    assert.match(unavailable,/Local AI requires a compatible ClipForge installation/);
    assert.match(unavailable,/Installing Ollama on your computer does not connect it/);
    const available = renderToStaticMarkup(createElement(AnalysisProgress,{...props,capabilities:{
      ...props.capabilities,ollamaReachable:true,enhancedAvailable:true,
      capabilities:{vision:{available:true},rerank:{available:true}},
    }}));
    assert.doesNotMatch(available,/This server cannot reach that service/);
  } finally {
    await vite.close();
  }
});
