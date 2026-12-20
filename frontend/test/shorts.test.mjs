import assert from 'node:assert/strict';
import test from 'node:test';
import { shortActions, shortsApi } from '../src/services/shorts.js';
const { Response } = globalThis;

test('gallery offers review actions only in eligible states', () => {
  assert.deepEqual(shortActions({status:'draft'}),['approve','reject']);
  assert.deepEqual(shortActions({status:'approved'}),['reject']);
  assert.deepEqual(shortActions({status:'approved',canRetry:true}),['retry','reject']);
  for (const status of ['ready','rejected','rendering']) assert.deepEqual(shortActions({ status }),[]);
});

test('Short deletion sends only an authenticated identifier and surfaces protected-cleanup conflicts', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url.pathname, '/api/shorts/owned-short');
    assert.equal(init.method, 'DELETE');
    assert.equal(init.headers.Authorization, 'Bearer owner');
    assert.equal(init.body, undefined);
    return Response.json({ error: { code: 'SHORT_IN_USE', message: 'Wait for publishing to finish' } }, { status: 409 });
  });
  await assert.rejects(shortsApi.remove('owner', 'owned-short'), { code: 'SHORT_IN_USE', status: 409 });
});
test('gallery sends bearer headers, selected layout and expected delivery; private MP4 is a Blob', async t => {
  const calls = [];
  t.mock.method(globalThis,'fetch',async (url, init) => {
    calls.push([url.pathname, init.method,init.body && JSON.parse(init.body)]);
    assert.equal(init.headers.Authorization,'Bearer test');
    assert.equal(url.search,'');
    return url.pathname.endsWith('/file') ? new Response('mp4') : Response.json({});
  });
  await shortsApi.create('test','m','blur_fill');
  await shortsApi.action('test',{id:'s',delivery:2},'retry');
  await shortsApi.list('test');
  assert.equal(await (await shortsApi.file('test','s')).text(),'mp4');
  assert.deepEqual(calls,[['/api/moments/m/shorts','POST',{layout:'blur_fill'}],
    ['/api/shorts/s/retry','POST',{delivery:2}],['/api/shorts','GET',undefined],['/api/shorts/s/file','GET',undefined]]);
});

