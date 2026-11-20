import { spawn } from 'node:child_process';
import { lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { mediaRoot } from '../videos/videos.storage.js';
import layouts from './layouts.json' with { type: 'json' };
import { legacyEdit, renderClip, shortEdl, validateEdl } from './edl.js';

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

function run(program, args, signal, onProgress) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'], signal });
    let stdout = '', stderr = '', failure;
    if (program === 'ffmpeg') {
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        const match = /^out_time_us=(\d+)$/.exec(line);
        if (match) onProgress?.(Number(match[1])/1_000_000);
      });
    } else child.stdout.on('data', chunk => {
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

export async function sourceDurationForEdit(video, end) {
  const duration = video.meta?.duration;
  if (Number.isFinite(duration) && duration >= end) return duration;
  const metadata = await probe(await originalPath(video), undefined, run);
  return Number(metadata.format?.duration);
}

export function renderArguments(source, inputEdl, metadata, destination) {
  const edl = validateEdl(inputEdl);
  const { clip } = renderClip(edl);
  const { in: start, out: end } = clip;
  const layout = edl.layout.preset;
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
  const input = '[0:' + video.index + ']trim=duration=' + edl.duration + ',setpts=PTS-STARTPTS,';
  const graph = overlay ? input + 'split[back][front];[back]' + crop + ',gblur=sigma=' + base.blur +
    '[bg];[front]scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1[fg];' +
    '[bg][fg]overlay=(W-w)/2:(H-h)/2[v]' : input + crop + '[v]';
  const audio = metadata.streams.find(s => s.codec_type === 'audio');
  const duration = String(edl.duration);
  return ['-nostdin','-v','error','-n','-ss',String(start),'-t',duration,...inputOptions,'-i',source,
    ...(audio ? [] : ['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
    '-filter_complex',graph,'-map','[v]','-map',audio ? '0:' + audio.index : '1:a:0',
    '-af','aresample=async=1:first_pts=0,atrim=duration=' + duration +
      ',loudnorm,aresample=48000,apad,atrim=duration=' + duration,
    '-t',duration,'-sn','-dn','-map_metadata','-1','-c:v','libx264','-preset','medium','-crf','18',
    '-pix_fmt','yuv420p','-r',String(edl.fps),'-c:a','aac','-b:a','192k','-ar','48000',
    '-movflags','+faststart','-progress','pipe:1',destination];
}

export function verifyOutput(data, duration, [width,height] = [1080,1920]) {
  const streams = data.streams ?? [];
  const v = streams.find(s => s.codec_type === 'video'), a = streams.find(s => s.codec_type === 'audio');
  if (!data.format?.format_name?.split(',').includes('mp4') ||
      streams.length !== 2 || v?.codec_name !== 'h264' || v.width !== width || v.height !== height ||
      a?.codec_name !== 'aac' || ![v,a].every(s => Number(s.duration) > 0 &&
        Math.abs(Number(s.duration) - duration) <= 0.1000000001)) throw new Error('Rendered MP4 failed stream or duration verification');
}

export async function renderMedia(video, input, destination, signal, { execute = run, sourceRoot = mediaRoot, onProgress } = {}) {
  const old = legacyEdit(input);
  let edl = old ? null : validateEdl(input);
  const assetPath = old ? 'video:'+old.videoId : renderClip(edl).asset.path;
  if (assetPath !== 'video:'+video._id) throw new Error('EDL asset path must reference the owned original video');
  const token = path.basename(destination, '.mp4');
  const shortId = path.basename(path.dirname(destination));
  const expected = await attemptPath({ userId: video.userId, _id: shortId }, token,
    { root: path.resolve(sourceRoot, '..', 'renders') });
  if (destination !== expected) throw new Error('Unsafe render destination');
  try {
    await lstat(destination);
    throw new Error('Render destination already exists');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const source = await originalPath(video, sourceRoot);
  const metadata = await probe(source, signal, execute);
  if (old) edl = shortEdl(old, Number(metadata.format?.duration));
  await execute('ffmpeg', renderArguments(source, edl, metadata, destination), signal, onProgress);
  await checkOutput(destination);
  verifyOutput(await probe(destination, signal, execute), edl.duration, edl.resolution);
}

