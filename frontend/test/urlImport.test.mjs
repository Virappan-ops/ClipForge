import assert from 'node:assert/strict';
import test from 'node:test';
import { importVideo, urlImportConfig } from '../src/services/videos.js';

test('Video Library uses authenticated JSON import and preserves boolean attestation', async (context) => {
  const calls = [];
  context.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ path: url.pathname, method: options.method, headers: options.headers, body: options.body });
    if (options.method !== 'POST') return globalThis.Response.json({ enabled: false });
    return globalThis.Response.json({ error: { message: 'URL import is disabled. Upload a file instead.' } }, { status: 403 });
  });
  assert.deepEqual(await urlImportConfig('owner'), { enabled: false });
  await assert.rejects(importVideo('owner', {
    title: 'Fixture', sourceUrl: 'https://youtu.be/aBcdEf12_3-', type: 'licensed', attested: true,
  }), /Upload a file instead/);
  assert.equal(calls[0].path, '/api/videos/import/config');
  assert.equal(calls[1].path, '/api/videos/import');
  assert.equal(calls[1].headers.Authorization, 'Bearer owner');
  assert.equal(calls[1].headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(calls[1].body).attested, true);
});
