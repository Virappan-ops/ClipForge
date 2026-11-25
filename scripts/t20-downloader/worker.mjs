import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdtemp, open, readdir, readFile, rm, statfs } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { verifyFixtureRoutes } from '../t20-isolation/fixtures.mjs';
import { authorized, canonicalYouTubeUrl, jobPath, maxBytes, proxyUrl,
  readJob, validKey, workerAddress } from './protocol.mjs';

export function buildArgs(url, metadata) {
  if (canonicalYouTubeUrl(url) !== url || !url) throw new Error('Invalid download URL');
  const args = ['--ignore-config', '--no-plugin-dirs', '--no-update', '--no-remote-components',
    '--no-playlist', '--no-cache-dir', '--socket-timeout', '8', '--retries', '0',
    '--fragment-retries', '0', '--proxy', proxyUrl, '--use-extractors', 'youtube',
    '--format', 'b[ext=mp4][protocol=https]'];
  if (metadata) args.push('--dump-single-json');
  else args.push('--match-filters', 'live_status=not_live', '--max-filesize', String(maxBytes),
    '--no-progress', '--output', 'video.mp4');
  return [...args, '--', url];
}

export function validateMetadata(info, url) {
  if (info?.id !== new URL(url).searchParams.get('v') || info.extractor_key !== 'Youtube' ||
      info.live_status !== 'not_live' || info.is_live !== false || info.playlist_id ||
      info._type === 'playlist' || info.entries || info.ext !== 'mp4' || info.protocol !== 'https') {
    throw new Error('Only individual, non-live YouTube videos with a progressive MP4 are supported');
  }
}

export function runDownloadProcess(args, directory, signal, {
  spawnProcess = spawn, killProcess = process.kill, timeout = 85_000,
} = {}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnProcess('/usr/local/bin/yt-dlp', args, {
      cwd: directory, shell: false, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: directory, TMPDIR: '/tmp',
        LANG: 'C.UTF-8', SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
        REQUESTS_CA_BUNDLE: '/etc/ssl/certs/ca-certificates.crt' },
    });
    const output = [];
    let bytes = 0;
    let failure;
    let checking = false;
    let finished = false;
    const kill = () => {
      if (!child.pid) return;
      try { killProcess(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') failure ??= error; }
    };
    const abort = (error) => {
      if (finished) return;
      failure ??= error;
      kill();
    };
    const onAbort = () => abort(signal.reason);
    const timer = setTimeout(() => abort(new Error('Downloader timed out')), timeout);
    const monitor = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        let total = 0;
        for (const name of await readdir(directory)) {
          const entry = await lstat(join(directory, name));
          if (!entry.isFile() || entry.nlink !== 1) throw new Error('Unsafe staging file');
          total += entry.size;
        }
        if (total > maxBytes) throw new Error('Download size limit exceeded');
      } catch (error) {
        if (error.code !== 'ENOENT') abort(error);
      } finally { checking = false; }
    }, 100);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > 2 * 1024 * 1024) abort(new Error('Downloader output limit exceeded'));
        else if (stream === child.stdout) output.push(chunk);
      });
    }
    child.once('error', (error) => { failure ??= error; });
    child.once('close', (code) => {
      finished = true;
      clearInterval(monitor);
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      kill();
      if (failure || code !== 0) reject(failure ?? new Error('Downloader failed'));
      else resolve(Buffer.concat(output).toString('utf8'));
    });
  });
}

export async function openResult(directory) {
  const names = await readdir(directory);
  if (names.length !== 1 || names[0] !== 'video.mp4') throw new Error('Incomplete download');
  const file = await open(join(directory, 'video.mp4'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size <= 0 || info.size > maxBytes) throw new Error('Unsafe download');
    return { file, size: info.size };
  } catch (error) {
    await file.close();
    throw error;
  }
}

export function createWorker({ key, stage = '/stage', run = runDownloadProcess }) {
  let active = false;
  return createServer({ headersTimeout: 5000, requestTimeout: 5000, maxHeaderSize: 4096 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== jobPath) return response.writeHead(404).end();
    if (!authorized(request, key)) return response.writeHead(401).end();
    if (active) return response.writeHead(429).end();
    active = true;
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(100_000)]);
    response.once('close', () => { if (!response.writableFinished) abort.abort(); });
    let directory;
    let file;
    try {
      const url = await readJob(request);
      directory = await mkdtemp(join(stage, 'job-'));
      validateMetadata(JSON.parse(await run(buildArgs(url, true), directory, signal)), url);
      await run(buildArgs(url, false), directory, signal);
      const result = await openResult(directory);
      file = result.file;
      response.writeHead(200, { 'content-type': 'video/mp4', 'content-length': result.size });
      await pipeline(file.createReadStream({ autoClose: false }), response, { signal });
    } catch {
      if (response.headersSent) response.destroy();
      else response.writeHead(422).end();
    } finally {
      try {
        await file?.close();
        if (directory) await rm(directory, { recursive: true, force: true });
        active = false;
      } catch (error) {
        // Stop accepting new work if attempt cleanup could not be confirmed.
        console.error('Downloader staging cleanup failed', error.code);
      }
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.URL_IMPORT_WORKER_KEY;
  if (!validKey(key)) throw new Error('URL import worker key is unconfigured');
  await verifyFixtureRoutes([{ address: workerAddress, v4Prefix: '00FD1EAC',
    v6Prefix: 'fd2000cf025300000000000000000000' }]);
  if (process.getuid() !== 1000 || process.getgid() !== 1000) throw new Error('Unexpected worker identity');
  const mountinfo = await readFile('/proc/self/mountinfo', 'utf8');
  const status = await readFile('/proc/self/status', 'utf8');
  if (!/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status)) throw new Error('Unexpected worker privileges');
  for (const [target, limit, noexec] of [['/tmp', 128, false], ['/stage', 72, true]]) {
    const row = mountinfo.split('\n').map((line) => line.split(' ')).find((fields) => fields[4] === target);
    const fs = await statfs(target);
    const options = row?.[5].split(',') ?? [];
    if (row?.[row.indexOf('-') + 1] !== 'tmpfs' || fs.blocks * fs.bsize > limit * 1024 * 1024 ||
        !['nosuid', 'nodev', 'rw'].every((option) => options.includes(option)) ||
        options.includes('noexec') !== noexec) throw new Error('Unexpected worker mount ' + target);
  }
  const root = mountinfo.split('\n').map((line) => line.split(' ')).find((fields) => fields[4] === '/');
  if (!root?.[5].split(',').includes('ro')) throw new Error('Worker root is writable');
  createWorker({ key }).listen(18890, workerAddress);
}
