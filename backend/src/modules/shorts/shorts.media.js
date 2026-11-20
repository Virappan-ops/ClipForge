import { spawn } from 'node:child_process';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { mediaRoot } from '../videos/videos.storage.js';
import layouts from './layouts.json' with { type: 'json' };

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const renderRoot = path.resolve(mediaRoot, '..', 'renders');
async function canonical(target) {
  if (path.relative(target, await realpath(target)) !== '') throw new Error('Unsafe media path');
}

export async function originalPath(video, root = mediaRoot) {
  const target = video.filePath;
  if (typeof target !== 'string' || path.join(root, path.basename(target)) !== target ||
      !uuid.test(path.parse(target).name) || !/^\.(mp4|mov|mkv|webm)$/i.test(path.extname(target))) {
    throw new Error('Invalid original upload path');
  }
  await canonical(target);
  const info = await lstat(target);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid original upload file');
  return target;
}

export async function attemptPath(short, token, { create = false, root = renderRoot } = {}) {
  if (![short.userId, short._id].every(id => /^[a-f0-9]{24}$/i.test(String(id))) || !uuid.test(token)) {
    throw new Error('Invalid render identity');
  }
  let directory = path.dirname(root);
  await canonical(directory);
  for (const part of [path.basename(root), String(short.userId), String(short._id)]) {
    directory = path.join(directory, part);
    if (create) await mkdir(directory).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await canonical(directory);
    if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid render directory');
  }
  return path.join(directory, token + '.mp4');
}

export async function checkOutput(file) {
  await canonical(file);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || !info.size) throw new Error('Invalid rendered file');
}

export async function discardAttempt(short, token, options) {
  try { await unlink(await attemptPath(short, token, options)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function run(program, args, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'], signal });
    let stdout = '', stderr = '', failure;
    child.stdout.on('data', chunk => {
      if (failure) return;
      stdout += chunk;
      if (stdout.length > 2_000_000) { failure = new Error('Probe output too large'); child.kill(); }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
    child.on('error', error => { failure = error; });
    child.once('close', code => {
      if (failure || code !== 0) reject(failure ?? new Error(program + ' failed: ' + stderr));
      else resolve(stdout);
    });
  });
}

const inputOptions = ['-protocol_whitelist','file','-format_whitelist','mov,matroska,webm'];
async function probe(file, signal, execute) {
  return JSON.parse(await execute('ffprobe', ['-v','error',...inputOptions,'-show_streams','-show_format','-of','json',file], signal));
}

export function renderArguments(source, edl, metadata, destination) {
  const { start, end, layout } = edl;
  const video = metadata.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const timeline = Number(metadata.format?.duration);
  const videoDuration = Number(video?.duration);
  const videoOffset = Number(video?.start_time ?? 0) - Number(metadata.format?.start_time ?? 0);
  if (!video || !Number.isInteger(video.index) || !Number.isFinite(timeline) ||
      !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start < videoOffset ||
      start >= end || end > timeline || (Number.isFinite(videoDuration) && end > videoOffset + videoDuration)) {
    throw new Error('Moment range outside original video timeline');
  }
  if (!Object.hasOwn(layouts, layout)) throw new Error('Unsupported layout');
  const [base, overlay] = layouts[layout];
  const [, , w, h] = base.dstRect;
  const crop = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase,crop=' + w + ':' + h + ',setsar=1';
  const input = '[0:' + video.index + ']';
  const graph = overlay ? input + 'split[back][front];[back]' + crop + ',gblur=sigma=' + base.blur +
    '[bg];[front]scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg];' +
    '[bg][fg]overlay=(W-w)/2:(H-h)/2[v]' : input + crop + '[v]';
  const audio = metadata.streams.find(s => s.codec_type === 'audio');
  const duration = String(end - start);
  return ['-nostdin','-v','error','-n','-ss',String(start),'-t',duration,...inputOptions,'-i',source,
    ...(audio ? [] : ['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
    '-filter_complex',graph,'-map','[v]','-map',audio ? '0:' + audio.index : '1:a:0',
    '-af','aresample=async=1:first_pts=0,atrim=duration=' + duration +
      ',loudnorm,aresample=48000,apad,atrim=duration=' + duration,
    '-t',duration,'-sn','-dn','-map_metadata','-1','-c:v','libx264','-pix_fmt','yuv420p','-r','30',
    '-c:a','aac','-ar','48000','-movflags','+faststart',destination];
}

export function verifyOutput(data, duration) {
  const streams = data.streams ?? [];
  const v = streams.find(s => s.codec_type === 'video'), a = streams.find(s => s.codec_type === 'audio');
  if (!data.format?.format_name?.split(',').includes('mp4') ||
      streams.length !== 2 || v?.codec_name !== 'h264' || v.width !== 1080 || v.height !== 1920 ||
      a?.codec_name !== 'aac' || ![v,a].every(s => Number(s.duration) > 0 &&
        Math.abs(Number(s.duration) - duration) <= 0.1000000001)) throw new Error('Rendered MP4 failed stream or duration verification');
}

export async function renderMedia(video, edl, destination, signal, { execute = run, sourceRoot } = {}) {
  const source = await originalPath(video, sourceRoot);
  const metadata = await probe(source, signal, execute);
  await execute('ffmpeg', renderArguments(source, edl, metadata, destination), signal);
  await checkOutput(destination);
  verifyOutput(await probe(destination, signal, execute), edl.end - edl.start);
}

