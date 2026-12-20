import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import process from 'node:process';
import { URL } from 'node:url';
import config from '../vite.config.js';

test('hosted frontend builds require HTTPS API configuration without credentials', () => {
  const original = process.env.VITE_API_BASE_URL, vercel = process.env.VERCEL;
  try {
    process.env.VERCEL = '1';
    for (const api of ['http://localhost:4000', 'https://secret@api.example.test', 'https://api.example.test/path']) {
      process.env.VITE_API_BASE_URL = api;
      assert.throws(() => config({ mode: 'production' }));
    }
    process.env.VITE_API_BASE_URL = 'https://api.example.test';
    assert.deepEqual(config({ mode: 'production' }).envPrefix, ['VITE_API_BASE_URL', 'VITE_GOOGLE_LOGIN_CLIENT_ID']);
  } finally {
    if (original === undefined) delete process.env.VITE_API_BASE_URL; else process.env.VITE_API_BASE_URL = original;
    if (vercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = vercel;
  }
});

test('Vercel serves direct SPA routes through the existing index', async () => {
  const rules = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.deepEqual(rules.rewrites, [{ source: '/(.*)', destination: '/index.html' }]);
});

test('favicon uses the actual lime badge and dark slashes and is referenced by index',async()=>{
  const svg=await readFile(new URL('../public/favicon.svg',import.meta.url),'utf8');
  const index=await readFile(new URL('../index.html',import.meta.url),'utf8');
  assert.match(svg,/fill="#c4e864"/);assert.match(svg,/fill="#171e0f"/);
  assert.match(svg,/skewX\(-7\)/);assert.match(svg,/skewX\(-16\)/);
  assert.equal((svg.match(/<path /g)||[]).length,2);
  assert.match(index,/href="\/favicon.svg"/);
});
