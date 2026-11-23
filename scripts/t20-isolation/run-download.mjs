import { spawn } from 'node:child_process';
import { readFile, readdir, rm, mkdir, lstat, statfs } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { event, fixture, verifyFixtureRoutes } from './fixtures.mjs';

const MiB = 1024 * 1024;
const stage = '/stage/attempt';
const outputLimit = 16 * MiB;
const diagnosticLimit = 256 * 1024;
const cleanEnv = {
  PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/stage', XDG_CONFIG_HOME: '/stage',
  TMPDIR: '/tmp', TEMP: '/tmp', TMP: '/tmp', LANG: 'C.UTF-8',
  SSL_CERT_FILE: '/fixture/ca.pem', REQUESTS_CA_BUNDLE: '/fixture/ca.pem',
};

async function inspectWorker() {
  const interfaces = Object.entries(networkInterfaces()).filter(([, rows]) => rows.some(row => !row.internal));
  if (interfaces.length !== 1) throw new Error('Unexpected number of worker network interfaces');
  const [, addresses] = interfaces[0];
  if (!addresses.some(row => row.address === fixture.worker4) ||
      !addresses.some(row => row.address === fixture.worker6) ||
      addresses.some(row => ![fixture.worker4, fixture.worker6].includes(row.address) &&
        !(row.family === 'IPv6' && row.address.startsWith('fe80:')))) {
    throw new Error('Unexpected worker interface addresses');
  }
  const routes = await verifyFixtureRoutes([
    { address: fixture.worker4, v4Prefix: '00FB1EAC', v6Prefix: 'fd2000cf025100000000000000000000' },
  ]);

  const status = await readFile('/proc/self/status', 'utf8');
  if (process.getuid() !== 1000 || process.getgid() !== 1000 ||
      !/^CapEff:\s+0+$/m.test(status) || !/^NoNewPrivs:\s+1$/m.test(status)) {
    throw new Error('Unexpected worker privilege settings');
  }
  const resolver = await readFile('/etc/resolv.conf', 'utf8');
  const nameservers = [...resolver.matchAll(/^nameserver\s+(\S+)\s*$/gm)].map(match => match[1]);
  if (nameservers.length !== 1 || nameservers[0] !== '127.0.0.11') {
    throw new Error('Unexpected worker DNS resolver');
  }
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).split('\n').map(line => line.split(' '));
  const root = mounts.find(row => row[4] === '/');
  if (!root?.[5].split(',').includes('ro')) throw new Error('Worker root is writable');
  for (const [target, limit, noexec] of [['/tmp', 128 * MiB, false], ['/stage', 32 * MiB, true]]) {
    const row = mounts.find(item => item[4] === target);
    const opts = row?.[5].split(',') ?? [];
    const fs = await statfs(target);
    const bytes = fs.blocks * fs.bsize;
    if (row?.[row.indexOf('-') + 1] !== 'tmpfs' || bytes <= 0 || bytes > limit ||
        !['nosuid', 'nodev', 'rw'].every(option => opts.includes(option)) ||
        opts.includes('noexec') !== noexec) throw new Error('Unexpected mount settings for ' + target);
    event('worker-mount', { target, bytes, options: opts });
  }
  event('worker-policy', { ...routes, nameservers, uid: process.getuid(), noNewPrivileges: true });
}

async function stagedBytes() {
  const entries = await readdir(stage);
  let size = 0;
  for (const name of entries) {
    const item = await lstat(path.join(stage, name));
    if (!item.isFile() || item.nlink !== 1) throw new Error('Unexpected staged output');
    size += item.size;
  }
  return size;
}

function runProcess(program, args, timeout, watchStage = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, detached: true,
      env: cleanEnv, cwd: '/stage', stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let length = 0;
    let failure;
    let checking = false;
    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') failure ??= error; }
    };
    const abort = error => { failure ??= error; killGroup(); };
    const deadline = setTimeout(() => abort(new Error('Child deadline exceeded')), timeout);
    const monitor = watchStage && setInterval(async () => {
      if (checking) return;
      checking = true;
      try { if (await stagedBytes() > outputLimit) abort(new Error('Output exceeds 16 MiB')); }
      catch (error) { abort(error); }
      finally { checking = false; }
    }, 100);
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', chunk => {
        length += chunk.length;
        if (length > diagnosticLimit) abort(new Error('Child diagnostics exceed 256 KiB'));
        else chunks.push(chunk);
      });
    }
    child.once('error', error => { failure ??= error; });
    child.once('close', (code, signal) => {
      clearTimeout(deadline);
      clearInterval(monitor);
      killGroup();
      const output = Buffer.concat(chunks).toString('utf8');
      if (failure) reject(new Error(failure.message + '\n' + output, { cause: failure }));
      else resolve({ code, signal, output });
    });
  });
}

async function download(mode) {
  const direct = mode === 'direct';
  const remux = mode === 'remux';
  const proxy = direct ? '' : 'http://' + fixture.proxy4 + ':' + fixture.proxyPort;
  const host = direct ? fixture.dest4 : fixture.origin;
  const source = 'https://' + host + ':' + fixture.https +
    (mode === 'redirect' ? '/redirect.mp4' : '/sample.mp4');
  await mkdir(stage, { mode: 0o700 });
  let accepted = false;
  try {
    const args = [
      '--ignore-config', '--no-plugin-dirs', '--no-update', '--no-remote-components',
      '--no-playlist', '--no-cache-dir', '--socket-timeout', '4', '--retries', '0',
      '--compat-options', 'no-certifi', '--proxy', proxy,
      '--max-filesize', String(outputLimit), '--ffmpeg-location', '/usr/bin',
      '--output', path.join(stage, 'result.%(ext)s'),
      ...(remux ? ['--verbose', '--remux-video', 'mkv'] : []),
      '--', source,
    ];
    const result = await runProcess('/usr/local/bin/yt-dlp', args, 30000, true);
    event('downloader-result', { mode, ...result });
    if (result.code !== 0) { process.exitCode = 10; return; }
    const filename = remux ? 'result.mkv' : 'result.mp4';
    const entries = await readdir(stage);
    const bytes = await stagedBytes();
    if (entries.length !== 1 || entries[0] !== filename || bytes <= 0 || bytes > outputLimit) {
      throw new Error('Incomplete or unsafe downloader output');
    }
    const probe = await runProcess('/usr/bin/ffprobe', ['-v', 'error', '-show_format', '-show_streams',
      '-of', 'json', path.join(stage, filename)], 4000);
    if (probe.code !== 0) throw new Error('ffprobe rejected downloader output');
    const data = JSON.parse(probe.output);
    const format = data.format?.format_name?.split(',') ?? [];
    if (!format.includes(remux ? 'matroska' : 'mp4') ||
        !data.streams?.some(stream => stream.codec_type === 'video') || !(Number(data.format?.duration) > 0)) {
      throw new Error('Unexpected media format, video stream or duration');
    }
    if (remux && !/ffmpeg command line:.*\/usr\/bin\/ffmpeg/i.test(result.output)) {
      throw new Error('Actual FFmpeg child invocation was not observed');
    }
    accepted = true;
    event('accepted-output', { mode, bytes, filename, format });
  } finally {
    await rm(stage, { recursive: true, force: true });
    const remaining = (await readdir('/stage')).length;
    event('stage-cleanup', { mode, accepted, remaining });
    if (remaining !== 0) throw new Error('Unexpected files remain in staging');
  }
}

async function main([mode, ...args]) {
  if (mode === 'idle') {
    setInterval(() => {}, 10000);
    return;
  }
  if (mode === 'preflight') { await inspectWorker(); return; }
  if (mode === 'probe-child') {
    const child = await runProcess('/usr/local/bin/node', ['/fixture/fixtures.mjs', 'probe', ...args], 3500);
    process.stdout.write(child.output);
    process.exitCode = child.code ?? 2;
    return;
  }
  if (['sample', 'remux', 'redirect', 'direct'].includes(mode)) { await download(mode); return; }
  throw new Error('Unknown launcher mode');
}

try { await main(process.argv.slice(2)); }
catch (error) { event('launcher-error', { message: error.message }); process.exitCode = 2; }
