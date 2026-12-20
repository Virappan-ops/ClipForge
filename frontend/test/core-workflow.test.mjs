import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildAnalysisPayload,
  findOverlappingMomentIds,
  selectRecommendedMomentIds,
  sortMomentsList,
} from '../src/hooks/useAiStudio.js';
import { groupShortsBySource } from '../src/hooks/useShorts.js';

test('buildAnalysisPayload preserves modes, explicit Gemini provider, and contentProfile weights', () => {
  assert.deepEqual(buildAnalysisPayload({ mode: 'standard', stage: 'vision' }), {
    mode: 'standard',
  });
  const gem = buildAnalysisPayload({
    mode: 'gemini',
    preferences: { targetCount: 4, durationPreset: '30-60', contentProfile: 'podcast' },
  });
  assert.equal(gem.mode, 'enhanced');
  assert.equal(gem.provider, 'gemini');
  assert.equal(gem.weightsProfile, 'podcast');
  assert.equal(gem.preferences.targetCount, 4);
});

test('selectRecommendedMomentIds, findOverlappingMomentIds, and sortMomentsList avoid duplicates and order cleanly', () => {
  const moments = [
    { _id: 'm1', start: 0, end: 20, score: 0.9, state: 'suggested' },
    { _id: 'm2', start: 5, end: 25, score: 0.85, state: 'suggested' },
    { _id: 'm3', start: 30, end: 50, score: 0.8, state: 'suggested' },
    { _id: 'm4', start: 60, end: 80, score: 0.95, state: 'rejected' },
  ];
  const recommended = selectRecommendedMomentIds(moments, { targetCount: 3 });
  assert.deepEqual(recommended, ['m1', 'm3']);
  assert.deepEqual([...findOverlappingMomentIds(moments, ['m1', 'm2'])], ['m1', 'm2']);
  assert.equal(findOverlappingMomentIds(moments, ['m1', 'm3']).size, 0);
  assert.deepEqual(sortMomentsList(moments, 'timeline').map((m) => m._id), ['m1', 'm2', 'm3', 'm4']);
});

test('groupShortsBySource groups by batch and falls back cleanly to video title', () => {
  const videos = new Map([['v1', { title: 'Race Session' }]]);
  const groups = groupShortsBySource([
    { id: 's1', videoId: 'v1', generationBatchId: 'b1' },
    { id: 's2', videoId: 'v1', generationBatchId: 'b1' },
    { id: 's3', videoId: 'v1', generationBatchId: null },
  ], videos);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].items.length, 2);
  assert.match(groups[0].label, /Race Session.*Batch/);
  assert.equal(groups[1].label, 'Race Session');
});


test('metadata origins distinguish partial AI, fallback, user and legacy values', async () => {
  const { metadataLabel } = await import('../src/utils/metadataProvenance.js');
  assert.match(metadataLabel({ source: 'ai', provider: 'gemini', model: 'test-model' }), /AI suggested.*gemini.*test-model/);
  assert.match(metadataLabel({ source: 'fallback' }), /fallback/);
  assert.equal(metadataLabel({ source: 'user' }), 'User edited');
  assert.equal(metadataLabel(null), 'Origin not recorded');
});

test('ShortCustomizeDialog loads edit revisions via editApi.read() and enables draft customization when loaded', async (t) => {
  const { fileURLToPath } = await import('node:url');
  const { createServer } = await import('vite');
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
  const { editApi } = await import('../src/services/edits.js');

  assert.equal(typeof editApi('a'.repeat(24), 'tok').read, 'function');
  assert.equal(editApi('a'.repeat(24), 'tok').load, undefined);

  const vite = await createServer({
    root: fileURLToPath(new globalThis.URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const mod = await vite.ssrLoadModule('/src/components/shorts/ShortCustomizeDialog.jsx');
    const ShortCustomizeDialog = mod.default;
    const { fetchCustomizeEdit, isCustomizeSaveDisabled } = mod;
    const editId = 'e'.repeat(24);
    const shortId = 's'.repeat(24);
    const edl = {
      layout: { preset: 'gameplay_full' },
      captions: { enabled: true, presetId: 'classic-v1', offset: 0, wordOverrides: [] },
      tracks: [{ type: 'video', items: [{ in: 2, out: 17, transform: { x: 0, y: 0, scale: 1 } }] }],
    };

    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      requests.push({ path: url.pathname, method: init.method, auth: init.headers.Authorization });
      return globalThis.Response.json({ id: editId, shortId, shortStatus: 'draft', version: 3, editRevision: 3, edl });
    });

    const controller = new globalThis.AbortController();
    const loaded = await fetchCustomizeEdit(editId, 'tok', controller.signal);
    assert.equal(loaded.version, 3);
    assert.deepEqual(requests, [{ path: `/api/edits/${editId}`, method: 'GET', auth: 'Bearer tok' }]);

    assert.equal(isCustomizeSaveDisabled({ customizing: false, conflict: false, isDraft: true, editVersion: undefined }), true);
    assert.equal(isCustomizeSaveDisabled({ customizing: false, conflict: false, isDraft: true, editVersion: 3 }), false);
    assert.equal(isCustomizeSaveDisabled({ customizing: false, conflict: true, isDraft: true, editVersion: 3 }), true);
    assert.equal(isCustomizeSaveDisabled({ customizing: false, conflict: false, isDraft: false, editVersion: undefined }), false);

    // Confirm component mounts cleanly under React Query SSR (Dialog.Portal omits body on server)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['short-customize-edit', 'tok', editId], loaded);
    qc.setQueryData(['short-customize-captions', 'tok', shortId], { available: true, words: [] });
    const markup = renderToStaticMarkup(createElement(
      QueryClientProvider,
      { client: qc },
      createElement(ShortCustomizeDialog, {
        open: true,
        onOpenChange: () => {},
        token: 'tok',
        onCustomize: () => {},
        customizing: false,
        short: {
          id: shortId,
          editId,
          videoId: 'v'.repeat(24),
          status: 'draft',
          title: 'Draft Short',
          description: 'Desc',
          hashtags: ['gta6'],
          duration: 15,
          metadataProvenance: { title: { source: 'user' }, description: { source: 'fallback' } },
        },
      }),
    ));
    assert.equal(typeof markup, 'string');
  } finally {
    await vite.close();
  }
});

test('selectRecommendedMomentIds skips already generated or overlapping Shorts and retryBatchFailed calls retry-failed API', async () => {
  const { createAiStudioApi } = await import('../src/services/aiStudio.js');
  const moments = [
    { _id: 'm1', start: 0, end: 18, score: 0.95, state: 'suggested', existingShort: { id: 's1', status: 'ready' } },
    { _id: 'm2', start: 2, end: 20, score: 0.92, state: 'suggested', overlappingShorts: [{ id: 's1', status: 'ready', title: 'S1' }] },
    { _id: 'm3', start: 40, end: 58, score: 0.85, state: 'suggested', existingShort: null, overlappingShorts: [] },
    { _id: 'm4', start: 62, end: 80, score: 0.80, state: 'suggested', existingShort: null, overlappingShorts: [] },
  ];
  assert.deepEqual(selectRecommendedMomentIds(moments, { targetCount: 3 }), ['m3', 'm4']);
  assert.deepEqual(selectRecommendedMomentIds(moments, { targetCount: 3, excludeGenerated: false }), ['m1', 'm3', 'm4']);

  const calls = [];
  const api = createAiStudioApi({
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, method: init.method, auth: init.headers.Authorization });
      return globalThis.Response.json({ batch: { id: 'b1', status: 'completed' } });
    },
  });
  const res = await api.retryBatchFailed('run1', 'b1', 'tok');
  assert.equal(res.batch.id, 'b1');
  assert.deepEqual(calls, [{ path: '/api/analysis/run1/batches/b1/retry-failed', method: 'POST', auth: 'Bearer tok' }]);
});
