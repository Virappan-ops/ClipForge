import assert from 'node:assert/strict';
import test from 'node:test';
import { brandApi, describeRenderStage } from '../src/services/brand.js';
import {
  THUMBNAIL_ASPECT_RATIOS,
  THUMBNAIL_STYLES,
  createThumbnailState,
} from '../src/config/brandTemplates.js';

test('Brand Studio uploads PNG as authenticated multipart and downloads the generated response as a Blob', async () => {
  const calls = [];
  const api = brandApi('fixture',undefined,async (url,options) => {
    calls.push({url,options});
    if (url.pathname.endsWith('/thumbnail') || url.pathname.endsWith('/file')) {
      return new globalThis.Response('bin', { headers: { 'Content-Type': url.pathname.endsWith('/file') ? 'video/mp4' : 'image/png' } });
    }
    if (url.pathname.endsWith('/renders')) {
      return globalThis.Response.json({ render: { id: 'r1', status: 'approved' }, renders: [{ id: 'r1', status: 'approved' }] });
    }
    if (url.pathname.endsWith('/retry')) {
      return globalThis.Response.json({ render: { id: 'r1', status: 'approved', delivery: 2 } });
    }
    return globalThis.Response.json({kit:{hasLogo:true}});
  });
  const file = new globalThis.Blob(['fixture'],{type:'image/png'});
  assert.equal((await api.upload('kit',file)).kit.hasLogo,true);
  assert.equal(calls[0].options.headers.Authorization,'Bearer fixture');
  assert.equal(calls[0].options.body.get('logo').type,'image/png');
  const input = {
    videoId:'video', kitId:'kit', seconds:1.25, template:'cinematic', aspectRatio:'9:16',
    title:'Highlight', subtitle:'CHAPTER I', headlineFont:'Playfair Display', headlineSize:64,
    headlineWeight:700, textColor:'#F5F2EB', accentColor:'#D8A657', textAlign:'center',
    textPosition:'bottom', outline:false, shadow:true, overlayOpacity:78, cropX:40, cropY:50, useWatermark:true,
  };
  const output = await api.thumbnail(input);
  assert.equal(output.type,'image/png');
  assert.deepEqual(JSON.parse(calls[1].options.body),input);
  assert.equal(calls[1].options.headers.Authorization,'Bearer fixture');

  const created = await api.startRender({ videoId: 'video', kitId: 'kit' });
  assert.equal(created.render.id, 'r1');
  assert.equal(calls[2].url.pathname, '/api/brand/renders');
  const list = await api.listRenders('video');
  assert.equal(list.renders.length, 1);
  assert.equal(calls[3].url.searchParams.get('videoId'), 'video');
  const retried = await api.retryRender('r1');
  assert.equal(retried.render.delivery, 2);
  const mp4 = await api.renderFile('r1', true);
  assert.equal(mp4.type, 'video/mp4');
  assert.equal(calls[5].url.searchParams.get('download'), '1');
});

test('Thumbnail templates expose 8 distinct styles and 3 supported aspect ratios with 9:16 default', () => {
  assert.equal(THUMBNAIL_STYLES.length, 8);
  assert.equal(new Set(THUMBNAIL_STYLES.map(s => s.id)).size, 8);
  assert.deepEqual(THUMBNAIL_ASPECT_RATIOS.map(r => [r.id, r.width, r.height]), [
    ['9:16', 1080, 1920],
    ['16:9', 1280, 720],
    ['1:1', 1080, 1080],
  ]);
  const state = createThumbnailState('cinematic');
  assert.equal(state.aspectRatio, '9:16');
  assert.equal(state.cropX, 50);
  assert.equal(state.cropY, 50);
});

test('describeRenderStage distinguishes accepted, queued, waiting_worker, waiting_resource, rendering, ready, and failed truthfully', () => {
  const accepted = describeRenderStage({ status: 'approved', stage: 'accepted', percent: 0, percentAvailable: false });
  assert.equal(accepted.kind, 'accepted');
  assert.equal(accepted.percent, null);
  assert.notEqual(accepted.buttonLabel, 'Rendering…');

  const queued = describeRenderStage({ status: 'approved', stage: 'queued', percentAvailable: false });
  assert.equal(queued.kind, 'queued');
  assert.equal(queued.badge, 'Queued');
  assert.notEqual(queued.buttonLabel, 'Rendering…');

  const workerOffline = describeRenderStage({ status: 'approved', stage: 'waiting_worker', percentAvailable: false });
  assert.equal(workerOffline.kind, 'waiting_worker');
  assert.equal(workerOffline.badge, 'Worker offline');
  assert.equal(workerOffline.tone, 'error');

  const waitingResource = describeRenderStage({ status: 'approved', stage: 'waiting_resource', stageLabel: 'Waiting for ingest', waitingReason: 'Ingest in progress' });
  assert.equal(waitingResource.kind, 'waiting_resource');
  assert.match(waitingResource.note, /Ingest/);

  // Must read real percent (never .progress) and show Rendering only when actually rendering
  const active = describeRenderStage({ status: 'rendering', stage: 'rendering', percent: 48, progress: 0, percentAvailable: true });
  assert.equal(active.kind, 'rendering');
  assert.equal(active.badge, 'Rendering · 48%');
  assert.equal(active.percent, 48);

  const ready = describeRenderStage({ status: 'ready', stage: 'ready', percent: 100, percentAvailable: true });
  assert.equal(ready.kind, 'ready');
  assert.equal(ready.badge, 'Ready');
  assert.equal(ready.isInFlight, false);

  const failed = describeRenderStage({ status: 'approved', canRetry: true, error: 'FFmpeg failed' });
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.badge, 'Failed');
  assert.equal(failed.note, 'FFmpeg failed');
});

test('brandApi.listRenders without videoId fetches all owner renders for page restoration', async () => {
  let requestedPath = '';
  let requestedSearch = '';
  const api = brandApi('fixture', undefined, async (url) => {
    requestedPath = url.pathname;
    requestedSearch = url.search;
    return globalThis.Response.json({ renders: [] });
  });
  await api.listRenders();
  assert.equal(requestedPath, '/api/brand/renders');
  assert.equal(requestedSearch, '');
});
