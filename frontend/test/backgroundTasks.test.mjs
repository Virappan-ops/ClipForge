import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath, URL } from 'node:url';
import { createServer } from 'vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { tasksApi, taskProgressMeta, taskTone } from '../src/services/tasks.js';

test('tasksApi calls authenticated GET /api/tasks and helpers map truthful states', async () => {
  let seen;
  const api = tasksApi('tok-123', undefined, async (url, options) => {
    seen = { pathname: url.pathname, auth: options.headers.Authorization };
    return globalThis.Response.json({ activeCount: 1, tasks: [] });
  });
  const data = await api.list();
  assert.deepEqual(seen, { pathname: '/api/tasks', auth: 'Bearer tok-123' });
  assert.equal(data.activeCount, 1);

  assert.equal(taskTone({ stage: 'completed' }), 'success');
  assert.equal(taskTone({ stage: 'waiting_worker' }), 'error');
  assert.equal(taskTone({ stage: 'running' }), 'neutral');

  assert.deepEqual(taskProgressMeta({ stage: 'running', percent: 72, percentAvailable: true }), {
    showBar: true,
    indeterminate: false,
    percent: 72,
  });
  assert.deepEqual(taskProgressMeta({ stage: 'queued', percent: 0, percentAvailable: false }), {
    showBar: true,
    indeterminate: true,
    percent: null,
  });
  assert.deepEqual(taskProgressMeta({ stage: 'waiting_worker', percent: null, percentAvailable: false }), {
    showBar: false,
    indeterminate: false,
    percent: null,
  });
});

test('Navbar BackgroundTasksMenu, BrandPreview, and BrandRendersPanel SSR-render cleanly with truthful labels', async () => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
    appType: 'custom',
  });
  try {
    const { default: BackgroundTasksMenu } = await vite.ssrLoadModule('/src/components/BackgroundTasksMenu.jsx');
    const { default: BrandPreview } = await vite.ssrLoadModule('/src/components/brand/BrandPreview.jsx');
    const { default: BrandRendersPanel } = await vite.ssrLoadModule('/src/components/brand/BrandRendersPanel.jsx');
    const { BRAND_TEMPLATES, createTemplateState } = await vite.ssrLoadModule('/src/config/brandTemplates.js');

    const qc = new QueryClient();
    const menuHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(MemoryRouter, null, createElement(BackgroundTasksMenu)),
      ),
    );
    assert.match(menuHtml, /Background tasks/);

    const tpl = BRAND_TEMPLATES[0];
    const previewHtml = renderToStaticMarkup(
      createElement(BrandPreview, {
        kit: { id: 'k1', name: 'JAAT-1', watermark: { pos: 'top-right', opacity: 0.7, scale: 0.15 } },
        videoId: 'v1',
        template: tpl,
        templateState: createTemplateState(tpl),
        activeRender: {
          id: 'r1',
          videoId: 'v1',
          brandKitId: 'k1',
          title: 'scorpio · JAAT-1',
          videoTitle: 'scorpio',
          kitName: 'JAAT-1',
          status: 'approved',
          stage: 'waiting_worker',
          waitingReason: 'No render worker process is currently online',
          percent: null,
          percentAvailable: false,
        },
      }),
    );
    assert.match(previewHtml, /Worker offline/);
    assert.doesNotMatch(previewHtml, /0%/);

    const listHtml = renderToStaticMarkup(
      createElement(BrandRendersPanel, {
        renders: [
          {
            id: 'r2',
            title: 'scorpio · JAAT-1',
            videoTitle: 'scorpio',
            kitName: 'JAAT-1',
            templateId: tpl.id,
            status: 'rendering',
            stage: 'rendering',
            percent: 65,
            percentAvailable: true,
          },
        ],
        selectedRenderId: 'r2',
      }),
    );
    assert.match(listHtml, /Rendering · 65%/);
    assert.match(listHtml, /scorpio · JAAT-1/);
  } finally {
    await vite.close();
  }
});
