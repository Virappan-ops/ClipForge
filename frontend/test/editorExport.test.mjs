import assert from 'node:assert/strict';
import test from 'node:test';
import { editApi, exportableRevision, exportSettings } from '../src/services/edits.js';

test('export uses only an acknowledged draft revision with no pending work or conflict', () => {
  const saved = { shortStatus:'draft', saveStatus:'idle', revision:7, editRevision:7 };
  assert.equal(exportableRevision(saved),7);
  for (const change of [{dirty:true},{conflict:{}},{saveStatus:'saving'},{saveStatus:'error'},
    {editRevision:null},{editRevision:6},{shortStatus:'approved'}]) {
    assert.equal(exportableRevision({...saved,...change}),null);
  }
});

test('export settings preserve clip edits, brandKitId, and scale preset regions to the saved canvas', () => {
  const edl = { resolution:[1080,1920], fps:30, tracks:[], export:{format:'mp4',bitrate:null},
    brandKitId:'a'.repeat(24),
    layout:{preset:'blur_fill',regions:[{src:'game',dstRect:[0,0,1080,1920]}]} };
  const result = exportSettings(edl,720,'16:9',24);
  assert.deepEqual(result.export,{format:'mp4',bitrate:null,width:1280,height:720,fps:24});
  assert.deepEqual(result.resolution,[1280,720]);
  assert.deepEqual(result.layout.regions[0].dstRect,[0,0,1280,720]);
  assert.equal(result.brandKitId,'a'.repeat(24));
  assert.equal(result.fps,24);
  assert.equal(result.tracks,edl.tracks);
  assert.deepEqual(edl.resolution,[1080,1920]);
});

test('export start carries If-Match and bearer auth; download enforces the shared Blob cap', async t => {
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url,options) => {
    calls.push({url,options});
    return options.method === 'POST' ? globalThis.Response.json({delivery:1}) :
      new globalThis.Response(null,{headers:{'Content-Length':String(128*1024*1024+1)}});
  });
  const api = editApi('edit','test');
  assert.deepEqual(await api.start(7),{delivery:1});
  assert.equal(calls[0].options.headers['If-Match'],'"7"');
  await assert.rejects(api.download('short'),/128 MiB/);
  assert.equal(calls[1].options.headers.Authorization,'Bearer test');
  assert.equal(calls[1].url.pathname,'/api/shorts/short/file');
});

test('export cancel invokes POST /render/cancel with bearer auth cleanly', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options });
    return globalThis.Response.json({ status: 'draft', stage: 'cancelled' });
  });
  const api = editApi('edit123', 'tok');
  const res = await api.cancel(3);
  assert.equal(calls[0].options.headers['If-Match'], '"3"');
  assert.equal(res.status, 'draft');
  assert.equal(res.stage, 'cancelled');
  assert.equal(calls[0].url.pathname, '/api/edits/edit123/render/cancel');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer tok');
});
