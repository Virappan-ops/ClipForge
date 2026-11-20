import assert from 'node:assert/strict';
import test from 'node:test';
import { analysisIsActive, nextTranscriptPage, runPollInterval, seekVideo } from '../src/hooks/useAiStudio.js';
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
