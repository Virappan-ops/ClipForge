import { spawn } from 'node:child_process';
import { lstat, mkdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { mediaRoot } from '../videos/videos.storage.js';
import layouts from './layouts.json' with { type: 'json' };
import { legacyEdit, renderTimeline, shortEdl, validateEdl } from './edl.js';
import { captionCues, captionsEnabled } from '../../../../shared/edl/captions.mjs';
import { captionFilter, makeAss, windowsFonts } from './ass.js';
import { validWatermark } from '../brand/brand.service.js';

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

export async function readyShortPath(short) {
  if (short.status !== 'ready' || !short.attemptToken) throw new Error('Rendered Short unavailable');
  const file = await attemptPath(short,short.attemptToken);
  if (file !== short.renderPath) throw new Error('Rendered Short unavailable');
  await checkOutput(file);
  return file;
}

export async function checkOutput(file) {
  await canonical(file);
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1 || !info.size) throw new Error('Invalid rendered file');
}

async function discardCaptions(directory) {
  try {
    await canonical(directory);
    for (const file of ['captions.ass','watermark.png']) {
      await unlink(path.join(directory,file)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    await rmdir(directory);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export async function discardAttempt(short, token, options) {
  try {
    const output = await attemptPath(short, token, options);
    await discardCaptions(output + '.captions');
    await unlink(output);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function run(program, args, signal, onProgress, cwd) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, windowsHide: true, stdio: ['ignore','pipe','pipe'], signal, cwd });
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

export async function sourceDurationForEdit(video, end, { probeOriginal = false } = {}) {
  const duration = video.meta?.duration;
  if (!probeOriginal && Number.isFinite(duration) && duration >= end) return duration;
  const metadata = await probe(await originalPath(video), undefined, run);
  return Number(metadata.format?.duration);
}

export async function proxyDurationForEdit(video, sourceHash) {
  if (!/^[a-f0-9]{64}$/.test(sourceHash ?? '') || video.ingest?.source?.sha256 !== sourceHash ||
      video.ingest?.proxyHash !== sourceHash) return null;
  const proxy = path.resolve(mediaRoot, `${video._id}-${sourceHash.slice(0, 16)}-proxy.mp4`);
  if (video.proxyPath !== proxy || video.filePath === proxy) return null;
  try { await checkOutput(proxy); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const metadata = await probe(proxy, undefined, run);
  return Number(metadata.streams?.find(stream => stream.codec_type === 'video')?.duration);
}

function layoutGraph(input, edl, output, suffix = '') {
  const [w,h] = edl.resolution;
  const [base, overlay] = layouts[edl.layout.preset];
  const crop = 'scale=' + w + ':' + h + ':force_original_aspect_ratio=increase,crop=' + w + ':' + h + ',setsar=1';
  if (!overlay) return input + crop + output;
  const [back, front, bg, fg] = ['back','front','bg','fg'].map(name => '['+name+suffix+']');
  return input + 'split' + back + front + ';' + back + crop + ',gblur=sigma=' + base.blur +
    bg + ';' + front + 'scale=' + w + ':' + h + ':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1' + fg + ';' +
    bg + fg + 'overlay=(W-w)/2:(H-h)/2' + output;
}

function timelineInputs(source, edl, clips, video, audio) {
  const args = [], graph = [], picture = [], sound = [];
  const [w,h] = edl.resolution;
  let inputIndex = 0, cursor = 0;
  function segment(start, end, clip) {
    // Round absolute boundaries so fractional edits do not accumulate frame/sample drift.
    const frames = Math.round(end * edl.fps) - Math.round(start * edl.fps);
    const samples = Math.round(end * 48000) - Math.round(start * 48000);
    if (clip && !frames) throw new Error('Clip '+clip.id+' is shorter than one visible output frame');
    const index = inputIndex;
    if (clip) {
      args.push('-ss', String(clip.in), '-t', String(clip.out - clip.in), ...inputOptions, '-i', source);
      inputIndex++;
    }
    if (frames > 0) {
      const input = clip ? '['+index+':'+video.index+']setpts=PTS-STARTPTS,fps='+edl.fps+
        ':start_time=0,tpad=stop_mode=clone:stop_duration=1,' : 'color=black:s='+w+'x'+h+':r='+edl.fps+',';
      const label = '[v'+picture.length+']';
      // Normalize source dimensions before concatenation. Gaps already have the target dimensions.
      const trim = input+'trim=end_frame='+frames+',setpts=PTS-STARTPTS,';
      const output = 'format=yuv420p'+label;
      if (clip) {
        const laidOut = '[layout'+index+']';
        graph.push(layoutGraph(trim, edl, laidOut, index), laidOut+output);
      } else graph.push(trim+'setsar=1,'+output);
      picture.push(label);
    }
    if (samples > 0) {
      const input = clip && audio ? '['+index+':'+audio.index+']aresample=48000:async=1:first_pts=0,'+
        'aformat=channel_layouts=stereo,apad' : 'anullsrc=r=48000:cl=stereo';
      const label = '[a'+sound.length+']';
      graph.push(input+',atrim=end_sample='+samples+',asetpts=PTS-STARTPTS'+label);
      sound.push(label);
    }
  }
  for (const clip of clips) {
    if (cursor < clip.start) segment(cursor,clip.start);
    cursor = clip.start + clip.duration;
    segment(clip.start,cursor,clip);
  }
  if (cursor < edl.duration) segment(cursor,edl.duration);
  if (!picture.length || !sound.length) throw new Error('Timeline is shorter than one output frame or sample');
  graph.push(picture.join('')+'concat=n='+picture.length+':v=1:a=0,setpts=N/('+edl.fps+'*TB)[v]',
    sound.join('')+'concat=n='+sound.length+':v=0:a=1[a]');
  return [...args,'-filter_complex',graph.join(';'),'-map','[v]','-map','[a]'];
}

export function renderArguments(source, inputEdl, metadata, destination, burnCaptions = false, watermark) {
  const edl = validateEdl(inputEdl);
  const { clips } = renderTimeline(edl, { allowCaptions: burnCaptions, allowWatermark: Boolean(watermark) });
  if (watermark && (!validWatermark(watermark) || String(watermark.kitId) !== edl.watermarkKitId)) {
    throw new Error('Invalid accepted watermark snapshot');
  }
  const video = metadata.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const timeline = Number(metadata.format?.duration);
  const videoDuration = Number(video?.duration);
  const videoOffset = Number(video?.start_time ?? 0) - Number(metadata.format?.start_time ?? 0);
  if (!video || !Number.isInteger(video.index) || !Number.isFinite(timeline) || !Number.isFinite(videoOffset)) {
    throw new Error('Invalid original video timeline');
  }
  for (const clip of clips) {
    if (clip.in < videoOffset || clip.out > timeline || (Number.isFinite(videoDuration) && clip.out > videoOffset + videoDuration)) {
      throw new Error('Clip '+clip.id+' range outside original video timeline');
    }
  }
  const input = '[0:' + video.index + ']trim=duration=' + edl.duration + ',setpts=PTS-STARTPTS,';
  const audio = metadata.streams.find(s => s.codec_type === 'audio');
  const duration = String(edl.duration);
  const [first] = clips;
  const single = clips.length === 1 && first.start === 0 && first.duration === edl.duration;
  if (single && Math.round(edl.duration * edl.fps) === 0) {
    throw new Error('Clip '+first.id+' is shorter than one visible output frame');
  }
  const inputs = single ? ['-ss',String(first.in),'-t',duration,...inputOptions,'-i',source,
    ...(audio ? [] : ['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
    '-filter_complex',layoutGraph(input, edl, '[v]'),'-map','[v]','-map',audio ? '0:' + audio.index : '1:a:0',
    '-af','aresample=async=1:first_pts=0,atrim=duration=' + duration +
      ',loudnorm,aresample=48000,apad,atrim=duration=' + duration] : timelineInputs(source, edl, clips, video, audio);
  let output = '[v]';
  if (watermark) {
    const graph = inputs.indexOf('-filter_complex');
    const index = inputs.slice(0,graph).filter(arg => arg === '-i').length;
    const { pos,opacity,scale } = watermark;
    const edge = Math.max(1,Math.round(Math.min(...edl.resolution)*scale));
    const margin = Math.round(Math.min(...edl.resolution)*.035);
    const x = pos.endsWith('left') ? margin : 'W-w-'+margin;
    const y = pos.startsWith('top') ? margin : 'H-h-'+margin;
    inputs[graph+1] += ';['+index+':v]scale='+edge+':'+edge+
      ':force_original_aspect_ratio=decrease,setsar=1,format=rgba,colorchannelmixer=aa='+opacity+'[brand];'+
      output+'[brand]overlay=x='+x+':y='+y+':eof_action=repeat:format=auto[watermarked]';
    inputs.splice(graph,0,'-protocol_whitelist','file','-f','png_pipe','-i','watermark.png');
    output = inputs[inputs.indexOf('-map')+1] = '[watermarked]';
  }
  if (burnCaptions) {
    inputs[inputs.indexOf('-filter_complex')+1] += ';'+output+captionFilter+'[captioned]';
    inputs[inputs.indexOf('-map')+1] = '[captioned]';
  }
  const args = ['-nostdin','-v','error','-n',...inputs,
    '-t',duration,'-sn','-dn','-map_metadata','-1','-c:v','libx264','-preset','medium','-crf','18',
    '-pix_fmt','yuv420p','-r',String(edl.fps),'-c:a','aac','-b:a','192k','-ar','48000',
    '-movflags','+faststart','-progress','pipe:1',destination];
  if (args.reduce((n, arg) => n + arg.length + 3, 0) > 30000) throw new Error('Render command too large; reduce clips or gaps');
  return args;
}

export function verifyOutput(data, duration, [width,height] = [1080,1920], fps = 30) {
  const streams = data.streams ?? [];
  const v = streams.find(s => s.codec_type === 'video'), a = streams.find(s => s.codec_type === 'audio');
  const rate = /^(\d+)\/(\d+)$/.exec(v?.avg_frame_rate);
  if (!data.format?.format_name?.split(',').includes('mp4') ||
      streams.length !== 2 || v?.codec_name !== 'h264' || v.width !== width || v.height !== height ||
      !rate || Number(rate[2]) <= 0 || Number(rate[1]) / Number(rate[2]) !== fps ||
      a?.codec_name !== 'aac' || ![v,a].every(s => Number(s.duration) > 0 &&
        Math.abs(Number(s.duration) - duration) <= 0.1000000001)) throw new Error('Rendered MP4 failed stream or duration verification');
}

export async function renderMedia(video, input, destination, signal, {
  execute = run, sourceRoot = mediaRoot, onProgress, captionWords, watermark,
} = {}) {
  const old = legacyEdit(input);
  let edl = old ? null : validateEdl(input);
  const burn = !old && captionsEnabled(edl);
  const assetPath = old ? 'video:'+old.videoId :
    renderTimeline(edl, { allowCaptions: burn && Boolean(captionWords?.length), allowWatermark: Boolean(watermark) }).asset.path;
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
  if (watermark && (!Buffer.isBuffer(watermark.png) || !watermark.png.length || watermark.png.length > 512*1024)) {
    throw new Error('Accepted watermark PNG is unavailable');
  }
  const args = renderArguments(source, edl, metadata, destination, burn, watermark);
  if (burn) {
    try {
      const arial = path.join(windowsFonts, 'arial.ttf');
      await canonical(path.resolve(arial));
      if (!(await lstat(arial)).isFile()) throw new Error('Invalid Arial font');
    } catch {
      throw new Error('Caption rendering requires installed Arial in C:/Windows/Fonts');
    }
  }
  if (burn || watermark) {
    const directory = destination + '.captions';
    await mkdir(directory);
    try {
      if (burn) {
        const cues = captionCues(edl, captionWords);
        await writeFile(path.join(directory, 'captions.ass'), makeAss(edl,cues), { flag: 'wx' });
      }
      if (watermark) await writeFile(path.join(directory,'watermark.png'),watermark.png,{flag:'wx'});
      await execute('ffmpeg', args, signal, onProgress, directory);
    } catch (error) {
      if (burn && /No such filter[^\r\n]*ass|Filter not found/i.test(error.message)) {
        throw new Error('Caption rendering requires FFmpeg with the libass ass filter', { cause: error });
      }
      throw error;
    } finally { await discardCaptions(directory); }
  } else await execute('ffmpeg', args, signal, onProgress);
  await checkOutput(destination);
  verifyOutput(await probe(destination, signal, execute), edl.duration, edl.resolution, edl.fps);
}

