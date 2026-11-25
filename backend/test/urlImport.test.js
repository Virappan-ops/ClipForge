import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import request from 'supertest';
import { canonicalYouTubeUrl, exactVideoBytes, jobPath, maxBytes, workerUrl } from '../../scripts/t20-downloader/protocol.mjs';
import { connectTarget, createRelay, publicAddress } from '../../scripts/t20-downloader/proxy.mjs';
import { buildArgs, createWorker, openResult, runDownloadProcess, validateMetadata } from '../../scripts/t20-downloader/worker.mjs';

const id = 'aBcdEf12_3-';
const url = 'https://www.youtube.com/watch?v=' + id;
const metadata = { id, extractor_key: 'Youtube', live_status: 'not_live', is_live: false, ext: 'mp4', protocol: 'https' };
const key = 'a'.repeat(64);
const workerKey = 'b'.repeat(64);
const auth = 'Bearer ' + key;

test('URL import accepts only exact YouTube video URL forms', () => {
  for (const input of [url, 'https://youtube.com/watch?v=' + id, 'https://youtu.be/' + id, 'https://www.youtube.com/shorts/' + id]) {
    assert.equal(canonicalYouTubeUrl(input), url);
  }
  for (const input of [url + '&v=' + id, url + '&list=PL1', url + '#clip', 'http://www.youtube.com/watch?v=' + id,
    'https://www.youtube.com:443/watch?v=' + id, 'https://user@www.youtube.com/watch?v=' + id, 'https://127.0.0.1/watch?v=' + id,
    'https://www.youtube.com.example.test/watch?v=' + id, 'https://youtube.com/a/../watch?v=' + id,
    'https://youtu.be/' + id + '/extra', 'https://youtube.com/channel/' + id, 'https://youtube.com/playlist?list=PL1',
    'https://twitch.tv/videos/123', 'https://youtube.com/watch?v=short']) assert.equal(canonicalYouTubeUrl(input), null, input);
});

test('production proxy denies nonpublic, fixture and unapproved destinations and validates all DNS answers', async () => {
  for (const address of ['127.0.0.1', '10.20.30.40', '172.30.253.10', '192.168.0.1', '169.254.0.1',
    '198.18.0.1', '240.0.0.1', '::1', '::ffff:127.0.0.1', 'fd20::1', 'fe80::1', '2001:db8::1']) {
    assert.equal(publicAddress(address), false, address);
  }
  let lookups = 0;
  const resolver = { resolve4: async () => { lookups++; return ['142.250.1.1']; }, resolve6: async () => ['2607:f8b0::1'] };
  assert.deepEqual(await connectTarget('www.youtube.com:443', resolver), { host: '142.250.1.1', port: 443, family: 4 });
  assert.equal((await connectTarget('r1---sn-123.googlevideo.com:443', resolver)).host, '142.250.1.1');
  for (const target of ['origin.t20.test:8443', 'www.youtube.com:80', 'www.youtube.com.evil.test:443', '127.0.0.1:443']) {
    await assert.rejects(connectTarget(target, resolver), /Destination denied/);
  }
  assert.equal(lookups, 2);
  await assert.rejects(connectTarget('www.youtube.com:443', { ...resolver, resolve6: async () => ['::1'] }), /Address denied/);
  await assert.rejects(connectTarget('www.youtube.com:443', { ...resolver, resolve6: async () => { throw new Error('DNS failed'); } }), /DNS failed/);
});

test('only fixed downloader arguments are used and metadata rejects live and playlists', () => {
  assert.deepEqual(buildArgs(url, false), [
    '--ignore-config', '--no-plugin-dirs', '--no-update', '--no-remote-components',
    '--no-playlist', '--no-cache-dir', '--socket-timeout', '8', '--retries', '0',
    '--fragment-retries', '0', '--proxy', 'http://172.30.253.2:18888', '--use-extractors', 'youtube',
    '--format', 'b[ext=mp4][protocol=https]', '--match-filters', 'live_status=not_live',
    '--max-filesize', '67108864', '--no-progress', '--output', 'video.mp4', '--', url,
  ]);
  assert.throws(() => buildArgs('--proxy=x', false));
  validateMetadata(metadata, url);
  for (const change of [{ live_status: 'is_live', is_live: true }, { live_status: 'is_upcoming' },
    { _type: 'playlist', entries: [] }, { playlist_id: 'PL' }, { id: 'other' }, { protocol: 'm3u8' }]) {
    assert.throws(() => validateMetadata({ ...metadata, ...change }, url));
  }
});

test('downloader deadline and cancellation terminate a detached process group', async () => {
  for (const cancel of [false, true]) {
    const abort = new AbortController();
    const child = Object.assign(new EventEmitter(), { pid: 123, stdout: new PassThrough(), stderr: new PassThrough() });
    const calls = [];
    const operation = runDownloadProcess(buildArgs(url, false), '.', abort.signal, {
      timeout: 15,
      spawnProcess(program, _args, options) {
        assert.equal(program, '/usr/local/bin/yt-dlp');
        assert.equal(options.shell, false);
        assert.equal(options.detached, true);
        assert.equal(options.env.URL_IMPORT_WORKER_KEY, undefined);
        return child;
      },
      killProcess(pid, signal) {
        calls.push([pid, signal]);
        if (calls.length === 1) queueMicrotask(() => child.emit('close', null));
      },
    });
    if (cancel) abort.abort(new Error('Cancelled'));
    await assert.rejects(operation, cancel ? /Cancelled/ : /timed out/);
    assert.deepEqual(calls[0], [-123, 'SIGKILL']);
  }
});

test('worker authenticates jobs, bounds staged files and deletes attempts on success and failure', async () => {
  const stage = await mkdtemp(path.join(os.tmpdir(), 'clipforge-t20-worker-'));
  const calls = [];
  let mode = 'valid';
  const worker = createWorker({ key, stage, async run(args, directory) {
    calls.push(args);
    if (args.includes('--dump-single-json')) return JSON.stringify(mode === 'live' ? { ...metadata, is_live: true } : metadata);
    await writeFile(path.join(directory, mode === 'partial' ? 'video.mp4.part' : 'video.mp4'), 'fixture');
    return '';
  } });
  try {
    await request(worker).post(jobPath).send({ url }).expect(401);
    assert.equal(calls.length, 0);
    await request(worker).post(jobPath).set('Authorization', auth).send({ url, path: 'elsewhere' }).expect(422);
    assert.equal(calls.length, 0);
    await request(worker).post(jobPath).set('Authorization', auth).send({ url }).expect(200).expect('Content-Length', '7');
    assert.equal(calls.length, 2);
    // HTTP end can precede asynchronous cleanup.
    for (let attempt = 0; attempt < 50 && (await readdir(stage)).length; attempt++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(await readdir(stage), []);
    mode = 'live';
    await request(worker).post(jobPath).set('Authorization', auth).send({ url }).expect(422);
    assert.equal(calls.length, 3);
    for (let attempt = 0; attempt < 50 && (await readdir(stage)).length; attempt++) await new Promise((r) => setTimeout(r, 5));
    mode = 'partial';
    await request(worker).post(jobPath).set('Authorization', auth).send({ url }).expect(422);
    for (let attempt = 0; attempt < 50 && (await readdir(stage)).length; attempt++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(await readdir(stage), []);
    await assert.rejects(openResult(stage), /Incomplete/);
  } finally { await rm(stage, { recursive: true, force: true }); }
});

test('relay forwards only authenticated canonical jobs to the fixed worker URL', async () => {
  const seen = [];
  const relay = createRelay({ key, workerKey, async fetchResult(destination, options) {
    seen.push({ destination, header: options.headers.authorization, redirect: options.redirect, body: options.body });
    return new Response('movie', { headers: { 'content-length': '5', 'content-type': 'video/mp4' } });
  } });
  await request(relay).post(jobPath).send({ url }).expect(401);
  await request(relay).post(jobPath).set('Authorization', auth).send({ url: 'https://example.test/' }).expect(502);
  assert.equal(seen.length, 0);
  await request(relay).post(jobPath).set('Authorization', auth).send({ url }).expect(200);
  assert.deepEqual(seen, [{ destination: workerUrl, header: 'Bearer ' + workerKey,
    redirect: 'error', body: JSON.stringify({ url }) }]);
});

test('file handoff rejects oversized declarations, short bodies and trailing bytes', async () => {
  const receive = async (input, size) => {
    const chunks = [];
    for await (const chunk of exactVideoBytes(input, size)) chunks.push(chunk);
    return Buffer.concat(chunks);
  };
  const bytes = Buffer.from('test');
  await assert.rejects(receive([bytes], maxBytes + 1), /Invalid video size/);
  await assert.rejects(receive([bytes], 5), /Incomplete download/);
  await assert.rejects(receive([bytes], 3), /Download exceeds declared size/);
  assert.deepEqual(await receive([bytes], 4), bytes);
});
