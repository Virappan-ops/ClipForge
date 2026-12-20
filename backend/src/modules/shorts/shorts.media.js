import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { mediaRoot } from '../videos/videos.storage.js';
import layouts from './layouts.json' with { type: 'json' };
import { legacyEdit, renderTimeline, shortEdl, validateEdl } from './edl.js';
import { Asset } from '../../models/shorts.js';
import { Video } from '../../models/media.js';
import { captionCues, captionsEnabled } from '../../../../shared/edl/captions.mjs';
import { AUDIO_LIMITER_THRESHOLD, clipEmitsAudio, clipHasNonDefaultAudio, computeTrackAudibility } from '../../../../shared/edl/audio.mjs';
import {
  clipHasColorGrading,
  generateCubeLutText,
  hasNonZeroPointColor,
  resolveEffectiveColorGrade,
  resolveSharpenAmount,
  resolveVignetteParams,
} from '../../../../shared/edl/color.mjs';
import { applyEase, clipHasTransformOrKeyframes, IDENTITY_TRANSFORM } from '../../../../shared/edl/keyframes.mjs';
import {
  resolveClipTransitionAudioWindow,
  resolveVideoTrackTransitions,
  transitionIsActive,
} from '../../../../shared/edl/transitions.mjs';
import { compileClipTiming } from '../../../../shared/edl/timing.mjs';
import { buildBoundaryTransitionFilter, buildStandaloneFadeFilter } from './transitions.render.js';
import { buildEffectTracksFilter } from './effects.render.js';
import { captionFilter, makeAss } from './ass.js';
import { resolveCaptionFont } from '../../utils/fonts.js';
import { validWatermark } from '../brand/brand.service.js';
import { buildBrandTemplateVideoFilter } from '../brand/brand.render.js';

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

export async function originalAudioPath(asset, root = mediaRoot) {
  const target = asset?.path;
  if (typeof target !== 'string' || path.join(root, path.basename(target)) !== target ||
      !uuid.test(path.parse(target).name) || !/^\.(mp3|wav|m4a|aac|ogg|flac)$/i.test(path.extname(target))) {
    throw new Error('Invalid imported audio path');
  }
  await canonical(target);
  const info = await lstat(target);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Invalid imported audio file');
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
    const entries = await readdir(directory);
    for (const file of entries) {
      if (!/^(?:captions\.ass|watermark\.png|txt_\d+\.(?:txt|ass)|grade_\d+\.cube|filtergraph\.txt)$/.test(file)) continue;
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
const audioInputOptions = ['-protocol_whitelist','file','-format_whitelist','mov,matroska,webm,mp3,wav,aac,ogg,flac'];
async function probe(file, signal, execute, options = inputOptions) {
  return JSON.parse(await execute('ffprobe', ['-v','error',...options,'-show_streams','-show_format','-of','json',file], signal));
}

export function videoTimelineBounds(metadata) {
  const video = metadata?.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const timeline = Number(metadata?.format?.duration);
  const videoOffset = Number(video?.start_time ?? 0) - Number(metadata?.format?.start_time ?? 0);
  if (!video || !Number.isInteger(video.index) || !Number.isFinite(timeline) || !Number.isFinite(videoOffset)) {
    return null;
  }
  const videoDuration = Number(video.duration);
  const maxEnd = Number.isFinite(videoDuration) && videoDuration > 0
    ? Math.min(timeline, videoOffset + videoDuration)
    : timeline;
  const start = Math.max(0, videoOffset);
  const duration = maxEnd - start;
  if (!Number.isFinite(maxEnd) || !Number.isFinite(duration) || duration <= 0) return null;
  return {
    start,
    end: maxEnd,
    duration,
    timeline,
    videoOffset,
    videoDuration: Number.isFinite(videoDuration) && videoDuration > 0 ? videoDuration : null,
  };
}

export async function sourceTimelineForBrand(video) {
  const metadata = await probe(await originalPath(video), undefined, run);
  return videoTimelineBounds(metadata);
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

function ffFloat(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error('Invalid numeric filter parameter');
  const trimmed = n.toFixed(6).replace(/\.?0+$/, '');
  return trimmed === '-0' ? '0' : trimmed;
}

function ffEaseExpr(uExpr, ease = 'linear') {
  if (ease === 'easeIn') return '((' + uExpr + ')*(' + uExpr + '))';
  if (ease === 'easeOut') return '(1-(1-(' + uExpr + '))*(1-(' + uExpr + ')))';
  if (ease === 'easeInOut') {
    return 'if(lt((' + uExpr + '),0.5),2*(' + uExpr + ')*(' + uExpr + '),1-pow(-2*(' + uExpr + ')+2,2)/2)';
  }
  return '(' + uExpr + ')';
}

function ffKeyframeExpr(frames, fallback, timeVar = 't', factor = 1) {
  if (!Array.isArray(frames) || frames.length === 0) return ffFloat(fallback * factor);
  if (frames.length === 1) return ffFloat(frames[0].v * factor);
  let expr = ffFloat(frames[frames.length - 1].v * factor);
  for (let i = frames.length - 2; i >= 0; i--) {
    const a = frames[i];
    const b = frames[i + 1];
    const span = b.t - a.t;
    const endVal = ffFloat(b.v * factor);
    let segExpr;
    if (span <= 0) {
      segExpr = endVal;
    } else {
      const uExpr = '(((' + timeVar + ')-' + ffFloat(a.t) + ')/' + ffFloat(span) + ')';
      let eased = ffEaseExpr(uExpr, a.ease ?? 'linear');
      if (a.easeRange) {
        const [lo,hi] = a.easeRange;
        const origin = applyEase(lo,a.ease), width = applyEase(hi,a.ease)-origin;
        eased = width < 1e-12 ? uExpr : '(('+ffEaseExpr('('+lo+'+'+(hi-lo)+'*'+uExpr+')',a.ease)+'-'+origin+')/'+width+')';
      }
      segExpr = '(' + ffFloat(a.v * factor) + '+(' + ffFloat((b.v - a.v) * factor) + ')*(' + eased + '))';
    }
    expr = 'if(lt(' + timeVar + ',' + ffFloat(b.t) + '),' + segExpr + ',' + expr + ')';
  }
  return 'if(lte(' + timeVar + ',' + ffFloat(frames[0].t) + '),' + ffFloat(frames[0].v * factor) + ',' + expr + ')';
}

function atempoFilterChain(speed) {
  if (Math.abs(speed - 1) <= 1e-6) return '';
  const parts = [];
  let remaining = speed;
  while (remaining < 0.5 - 1e-9) {
    parts.push('atempo=0.5');
    remaining /= 0.5;
  }
  while (remaining > 2) {
    parts.push('atempo=2');
    remaining /= 2;
  }
  parts.push('atempo=' + ffFloat(remaining));
  return parts.join(',');
}

function parseVideoFps(video, fallback) {
  for (const field of [video?.avg_frame_rate, video?.r_frame_rate]) {
    const match = /^(\d+)\/(\d+)$/.exec(String(field || ''));
    if (match && Number(match[2]) > 0) {
      const value = Number(match[1]) / Number(match[2]);
      if (Number.isFinite(value) && value > 0) return value;
    }
  }
  return fallback;
}

function applyTransformAndKeyframes(inPad, outPad, clip, segW, segH, fps, frames, tag, graph) {
  const base = clip.transform ?? IDENTITY_TRANSFORM;
  const kf = clip.keyframes ?? {};
  const hasRot = (base.rotation ?? 0) !== 0 || (kf.rotation?.length ?? 0) > 0;
  const hasScale = (base.scale ?? 1) !== 1 || (kf.scale?.length ?? 0) > 0;
  const hasPos = (base.x ?? 0) !== 0 || (base.y ?? 0) !== 0 || (kf.x?.length ?? 0) > 0 || (kf.y?.length ?? 0) > 0;
  const hasOp = (base.opacity ?? 1) !== 1 || (kf.opacity?.length ?? 0) > 0;

  let currentPad = inPad;
  if (hasRot || hasScale || hasPos) {
    let chain = currentPad + 'setsar=1,format=rgba';
    if (hasRot) {
      const rotExpr = ffKeyframeExpr(kf.rotation, base.rotation ?? 0, 't', Math.PI / 180);
      chain += ',rotate=\'' + rotExpr + '\':ow=\'ceil(hypot(iw,ih)/2)*2\':oh=\'ceil(hypot(iw,ih)/2)*2\':c=0x00000000';
    }
    if (hasScale) {
      const rawScale = ffKeyframeExpr(kf.scale, base.scale ?? 1, 't', 1);
      const scaleExpr = 'max(0.1,min(5,' + rawScale + '))';
      const evalMode = kf.scale?.length ? ':eval=frame' : '';
      chain += ',scale=w=\'max(2,trunc((iw*(' + scaleExpr + '))/2)*2)\':h=\'max(2,trunc((ih*(' + scaleExpr + '))/2)*2)\'' + evalMode + ':flags=bilinear';
    }
    const xfPad = '[xf' + tag + ']';
    const bgPad = '[bgxf' + tag + ']';
    const ovPad = hasOp ? '[ov' + tag + ']' : outPad;
    const xExpr = ffKeyframeExpr(kf.x, base.x ?? 0, 't', 1);
    const yExpr = ffKeyframeExpr(kf.y, base.y ?? 0, 't', 1);
    const ovEval = (kf.scale?.length || kf.x?.length || kf.y?.length) ? ':eval=frame' : '';
    graph.push(
      chain + xfPad,
      'color=black:s=' + segW + 'x' + segH + ':r=' + fps + ',trim=end_frame=' + frames + ',setpts=N/(' + fps + '*TB),format=rgba' + bgPad,
      bgPad + xfPad + 'overlay=x=\'(W-w)/2+(' + xExpr + ')\':y=\'(H-h)/2+(' + yExpr + ')\'' + ovEval + ':shortest=1,setsar=1,format=yuv420p' + ovPad,
    );
    currentPad = ovPad;
  }

  if (hasOp) {
    const rawOp = ffKeyframeExpr(kf.opacity, base.opacity ?? 1, 'T', 1);
    const opExpr = 'clip(' + rawOp + ',0,1)';
    const srcPad = '[opsrc' + tag + ']';
    const bgOpPad = '[bgop' + tag + ']';
    graph.push(
      currentPad + 'setsar=1,format=yuv420p' + srcPad,
      'color=black:s=' + segW + 'x' + segH + ':r=' + fps + ',trim=end_frame=' + frames + ',setpts=N/(' + fps + '*TB),format=yuv420p' + bgOpPad,
      srcPad + bgOpPad + 'blend=all_expr=\'A*(' + opExpr + ')+B*(1-(' + opExpr + '))\':shortest=1,setsar=1,format=yuv420p' + outPad,
    );
  } else if (currentPad !== outPad) {
    graph.push(currentPad + 'setsar=1,format=yuv420p' + outPad);
  }
}

function curveAllocForClip(clip, start, end, edlFps) {
  const startFrame = Math.round(start * edlFps);
  const endFrame = Math.round(end * edlFps);
  const startSample = Math.round(start * 48000);
  const endSample = Math.round(end * 48000);
  const segTiming = clip?.speedCurve ? compileClipTiming(clip).segments : null;
  const curveAlloc = segTiming ? (() => {
    let prevF = startFrame, prevS = startSample;
    return segTiming.map((s, j) => {
      const last = j === segTiming.length - 1;
      const absF = last ? endFrame : Math.round((start + s.outOffsetEnd) * edlFps);
      const absS = last ? endSample : Math.round((start + s.outOffsetEnd) * 48000);
      const segFrames = Math.max(0, absF - prevF);
      const segSamples = Math.max(0, absS - prevS);
      prevF = absF;
      prevS = absS;
      return {
        ...s,
        sourceStart: s.srcOffsetStart,
        sourceEnd: s.srcOffsetEnd,
        sourceDuration: s.srcOffsetEnd - s.srcOffsetStart,
        segFrames,
        segSamples,
      };
    });
  })() : null;
  return {
    frames: endFrame - startFrame,
    samples: endSample - startSample,
    startSample,
    curveAlloc,
  };
}

function applyClipColorFilter(srcPad, dstPad, clip, graph, colorLuts) {
  const resolved = resolveEffectiveColorGrade(clip.color);
  const steps = [];
  if (hasNonZeroPointColor(resolved)) {
    const key = JSON.stringify(resolved);
    let lut = colorLuts.find(entry => entry.key === key);
    if (!lut) {
      lut = { key, filename: 'grade_' + colorLuts.length + '.cube', text: generateCubeLutText(resolved, 33) };
      colorLuts.push(lut);
    }
    steps.push('format=rgb24,lut3d=file=' + lut.filename + ':interp=tetrahedral');
  }
  const sharpenAmt = resolveSharpenAmount(resolved.sharpen);
  if (sharpenAmt > 0) {
    steps.push('unsharp=lx=5:ly=5:la=' + sharpenAmt + ':cx=5:cy=5:ca=0');
  }
  const vig = resolveVignetteParams(resolved.vignette);
  if (vig) {
    steps.push('vignette=angle=' + vig.angle + ':mode=' + vig.mode + ':eval=init');
  }
  if (!steps.length) {
    graph.push(srcPad + 'null' + dstPad);
    return;
  }
  steps.push('format=yuv420p');
  graph.push(srcPad + steps.join(',') + dstPad);
}

function timelineInputs(source, edl, { clips, videoTrack, audioTracks, video, audio, videoAsset, extraSources }, { useRawSourceForBrand = false, colorLuts = [] } = {}) {
  const args = [], graph = [], picture = [];
  const [w,h] = edl.resolution;
  const hasSrcDims = Number.isInteger(video?.width) && video.width > 0 && Number.isInteger(video?.height) && video.height > 0;
  const segW = useRawSourceForBrand && hasSrcDims ? video.width - (video.width % 2) : w;
  const segH = useRawSourceForBrand && hasSrcDims ? video.height - (video.height % 2) : h;
  const srcFps = parseVideoFps(video, edl.fps);
  const videoClipInputIndex = new Map();
  let inputIndex = 0, cursor = 0;

  let segCounter = 0;

  const resolveVideoSrc = (clip) => {
    if (!clip || !videoAsset || clip.assetId === videoAsset.id) {
      return { filePath: source, videoStream: video, audioStream: audio, srcFps };
    }
    const extra = extraSources.get(clip.assetId);
    if (!extra?.videoStream) throw new Error('Missing video source stream for asset ' + clip.assetId);
    return extra;
  };

  function videoSegment(start, end, clip, { pushPicture = true, standaloneIn = null, standaloneOut = null } = {}) {
    const srcInfo = clip ? resolveVideoSrc(clip) : null;
    const clipSrcFps = srcInfo?.srcFps ?? srcFps;
    const { frames, curveAlloc } = curveAllocForClip(clip, start, end, edl.fps);
    if (clip && !frames) throw new Error('Clip '+clip.id+' is shorter than one visible output frame');
    const index = inputIndex;
    const segTag = segCounter++;
    if (clip) {
      args.push('-ss', String(clip.in), '-t', String(clip.out - clip.in), ...inputOptions, '-i', srcInfo.filePath);
      videoClipInputIndex.set(clip, index);
      inputIndex++;
    }
    if (frames > 0) {
      let trim;
      if (clip && curveAlloc) {
        const activeV = curveAlloc.filter(s => s.segFrames > 0);
        const minSrc = activeV.length ? Math.min(...activeV.map(s => s.sourceDuration)) : 1;
        const preFps = Math.min(240, Math.max(edl.fps, Math.round(clipSrcFps || edl.fps), minSrc > 0 ? Math.ceil(2 / minSrc) : edl.fps));
        const pre = '['+index+':'+srcInfo.videoStream.index+']setpts=PTS-STARTPTS,fps='+preFps+':start_time=0,tpad=stop_mode=clone:stop_duration=1';
        if (activeV.length === 1) {
          const s = activeV[0];
          trim = pre+',trim=start='+ffFloat(s.sourceStart)+':end='+ffFloat(s.sourceEnd)+
            ',setpts=(PTS-STARTPTS)/'+ffFloat(s.speed)+',fps='+edl.fps+
            ':start_time=0,tpad=stop_mode=clone:stop_duration=1,trim=end_frame='+frames+',setpts=PTS-STARTPTS,';
        } else {
          const splitPads = activeV.map((_, k) => '[cv_in_'+index+'_'+k+']');
          graph.push(pre+',split='+activeV.length+splitPads.join(''));
          const outPads = [];
          activeV.forEach((s, k) => {
            const outPad = '[cv_out_'+index+'_'+k+']';
            outPads.push(outPad);
            graph.push(splitPads[k]+'trim=start='+ffFloat(s.sourceStart)+':end='+ffFloat(s.sourceEnd)+
              ',setpts=(PTS-STARTPTS)/'+ffFloat(s.speed)+',fps='+edl.fps+
              ':start_time=0,tpad=stop_mode=clone:stop_duration=1,trim=end_frame='+s.segFrames+',setpts=PTS-STARTPTS'+outPad);
          });
          const merged = '[cv_'+index+']';
          graph.push(outPads.join('')+'concat=n='+outPads.length+':v=1:a=0,tpad=stop_mode=clone:stop_duration=1,trim=end_frame='+frames+',setpts=N/('+edl.fps+'*TB)'+merged);
          trim = merged;
        }
      } else {
        const clipSpeed = clip ? (clip.speed ?? 1) : 1;
        const ptsSpeed = clip && Math.abs(clipSpeed - 1) > 1e-6
          ? 'setpts=(PTS-STARTPTS)/' + ffFloat(clipSpeed)
          : 'setpts=PTS-STARTPTS';
        const input = clip ? '['+index+':'+srcInfo.videoStream.index+']'+ptsSpeed+',fps='+edl.fps+
          ':start_time=0,tpad=stop_mode=clone:stop_duration=1,' : 'color=black:s='+segW+'x'+segH+':r='+edl.fps+',';
        // Normalize source dimensions before concatenation. Gaps match the normalized stream dimensions.
        trim = input+'trim=end_frame='+frames+',setpts=PTS-STARTPTS,';
      }
      const hasStandaloneFade = Boolean(clip && (standaloneIn || standaloneOut));
      const label = '[v'+segTag+']';
      const fadeInTarget = hasStandaloneFade ? '[fadein'+index+']' : label;
      const hasColor = Boolean(clip && clipHasColorGrading(clip));
      const hasXf = Boolean(clip && clipHasTransformOrKeyframes(clip));
      const xfinPad = '[xfin'+index+']';
      const baseTarget = hasColor ? '[colin'+index+']' : (hasXf ? xfinPad : fadeInTarget);
      const output = 'format=yuv420p'+baseTarget;
      const srcDiffersFromSeg = clip && (srcInfo.videoStream.width !== segW || srcInfo.videoStream.height !== segH);
      if (clip && !useRawSourceForBrand) {
        const laidOut = '[layout'+index+']';
        graph.push(layoutGraph(trim, edl, laidOut, index), laidOut+output);
      } else if (clip && srcDiffersFromSeg) {
        graph.push(trim+'scale='+segW+':'+segH+':force_original_aspect_ratio=increase,crop='+segW+':'+segH+',setsar=1,'+output);
      } else {
        graph.push(trim+'setsar=1,'+output);
      }
      if (hasColor) {
        applyClipColorFilter(baseTarget, hasXf ? xfinPad : fadeInTarget, clip, graph, colorLuts);
      }
      if (hasXf) {
        applyTransformAndKeyframes(xfinPad, fadeInTarget, clip, segW, segH, edl.fps, frames, '_' + index, graph);
      }
      if (hasStandaloneFade) {
        buildStandaloneFadeFilter(fadeInTarget, label, clip, edl.fps, standaloneIn, standaloneOut, graph);
      }
      if (pushPicture) picture.push(label);
      return { pad: label, frames };
    }
    return { pad: null, frames: 0 };
  }

  const txPlan = resolveVideoTrackTransitions(clips, edl.fps);
  if (txPlan.boundaries.length === 0 && txPlan.standaloneFades.length === 0) {
    for (const clip of clips) {
      if (cursor < clip.start) videoSegment(cursor, clip.start);
      cursor = clip.start + clip.duration;
      videoSegment(clip.start, cursor, clip);
    }
    if (cursor < edl.duration) videoSegment(cursor, edl.duration);
  } else {
    const standaloneInMap = new Map();
    const standaloneOutMap = new Map();
    for (const sf of txPlan.standaloneFades) {
      if (sf.edge === 'in') standaloneInMap.set(sf.clip.id, sf.transition);
      else standaloneOutMap.set(sf.clip.id, sf.transition);
    }
    const txInMap = new Map();
    const txOutMap = new Map();
    for (const b of txPlan.boundaries) {
      const txFrames = Math.round(b.end * edl.fps) - Math.round(b.start * edl.fps);
      txInMap.set(b.incoming.id, { boundary: b, txFrames });
      txOutMap.set(b.outgoing.id, { boundary: b, txFrames });
    }
    let pendingOutTail = null;
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const txIn = txInMap.get(clip.id);
      const txOut = txOutMap.get(clip.id);
      if (!txIn && cursor < clip.start) {
        videoSegment(cursor, clip.start);
      }
      const { pad: clipPad, frames: totalFrames } = videoSegment(clip.start, clip.start + clip.duration, clip, {
        pushPicture: false,
        standaloneIn: standaloneInMap.get(clip.id) ?? null,
        standaloneOut: standaloneOutMap.get(clip.id) ?? null,
      });
      const inF = txIn ? txIn.txFrames : 0;
      const outF = txOut ? txOut.txFrames : 0;
      const midF = totalFrames - inF - outF;
      if (midF < 0) throw new Error('Clip ' + clip.id + ' transitions exceed clip frame duration');

      let inHeadPad = null;
      let bodyPad = null;
      let outTailPad = null;
      const branchCount = (inF > 0 ? 1 : 0) + (midF > 0 ? 1 : 0) + (outF > 0 ? 1 : 0);
      if (branchCount <= 1 && inF === 0 && outF === 0) {
        bodyPad = clipPad;
      } else {
        const splitLabels = [];
        if (inF > 0) splitLabels.push('[spl_' + i + '_' + splitLabels.length + ']');
        if (midF > 0) splitLabels.push('[spl_' + i + '_' + splitLabels.length + ']');
        if (outF > 0) splitLabels.push('[spl_' + i + '_' + splitLabels.length + ']');
        if (splitLabels.length === 1) {
          const singleSrc = clipPad;
          if (inF > 0) {
            inHeadPad = '[c_in_' + i + ']';
            graph.push(singleSrc + 'trim=start_frame=0:end_frame=' + inF + ',setpts=PTS-STARTPTS' + inHeadPad);
          } else if (midF > 0) {
            bodyPad = singleSrc;
          } else {
            outTailPad = '[c_out_' + i + ']';
            graph.push(singleSrc + 'trim=start_frame=' + (totalFrames - outF) + ':end_frame=' + totalFrames + ',setpts=PTS-STARTPTS' + outTailPad);
          }
        } else {
          graph.push(clipPad + 'split=' + splitLabels.length + splitLabels.join(''));
          let ptr = 0;
          if (inF > 0) {
            inHeadPad = '[c_in_' + i + ']';
            graph.push(splitLabels[ptr++] + 'trim=start_frame=0:end_frame=' + inF + ',setpts=PTS-STARTPTS' + inHeadPad);
          }
          if (midF > 0) {
            bodyPad = '[c_mid_' + i + ']';
            const midSrc = outF > 0 ? splitLabels[ptr++] : splitLabels[ptr];
            graph.push(midSrc + 'trim=start_frame=' + inF + ':end_frame=' + (inF + midF) + ',setpts=PTS-STARTPTS' + bodyPad);
          }
          if (outF > 0) {
            outTailPad = '[c_out_' + i + ']';
            graph.push(splitLabels[ptr] + 'trim=start_frame=' + (totalFrames - outF) + ':end_frame=' + totalFrames + ',setpts=PTS-STARTPTS' + outTailPad);
          }
        }
      }
      if (txIn && pendingOutTail && inHeadPad) {
        const txOutPad = '[tx_' + i + ']';
        buildBoundaryTransitionFilter({
          padA: pendingOutTail,
          padB: inHeadPad,
          outPad: txOutPad,
          transition: txIn.boundary.transition,
          txDuration: inF / edl.fps,
          tag: 'b' + i,
          graph,
        });
        picture.push(txOutPad);
      }
      if (bodyPad) picture.push(bodyPad);
      pendingOutTail = outTailPad;
      cursor = Math.max(cursor, clip.start + clip.duration);
    }
    if (cursor < edl.duration) videoSegment(cursor, edl.duration);
  }
  if (!picture.length) throw new Error('Timeline is shorter than one output frame or sample');
  graph.push(picture.join('')+'concat=n='+picture.length+':v=1:a=0,setpts=N/('+edl.fps+'*TB)[v]');

  // Unified multi-track audio mixer with silence base, sample-accurate alignment, fades, volume keyframes & limiter.
  const totalSamples = Math.round(edl.duration * 48000);
  if (totalSamples <= 0) throw new Error('Timeline is shorter than one output frame or sample');
  graph.push('anullsrc=r=48000:cl=stereo,atrim=end_sample=' + totalSamples + ',asetpts=PTS-STARTPTS[abase]');

  const { map: trackAudible } = computeTrackAudibility(edl.tracks);
  const assetsById = new Map(edl.assets.map(a => [a.id, a]));
  const soundEntries = [];
  if (videoTrack && trackAudible.get(videoTrack.id)) {
    for (const clip of clips) {
      if (clip.muted !== true && clipEmitsAudio(videoTrack, clip)) {
        soundEntries.push({ track: videoTrack, clip });
      }
    }
  }
  for (const track of audioTracks) {
    if (!trackAudible.get(track.id)) continue;
    for (const clip of track.items) {
      if (clip.muted !== true) {
        soundEntries.push({ track, clip });
      }
    }
  }

  const mixedPads = [];
  let soundCounter = 0;
  for (const { track, clip } of soundEntries) {
    const asset = assetsById.get(clip.assetId);
    const srcInfo = asset?.id === videoAsset?.id
      ? { filePath: source, audioStream: audio }
      : extraSources.get(clip.assetId);
    const srcAudio = srcInfo?.audioStream;
    if (!srcAudio) continue;

    const { samples: clipSamples, startSample, curveAlloc } = curveAllocForClip(
      clip, clip.start, clip.start + clip.duration, edl.fps,
    );
    if (clipSamples <= 0) continue;

    let aInputIdx = videoClipInputIndex.get(clip);
    if (aInputIdx === undefined) {
      aInputIdx = inputIndex;
      const opts = asset?.kind === 'video' ? inputOptions : audioInputOptions;
      args.push('-ss', String(clip.in), '-t', String(clip.out - clip.in), ...opts, '-i', srcInfo.filePath);
      inputIndex++;
    }

    const k = soundCounter++;
    const rawPad = '[araw_' + k + ']';
    if (curveAlloc) {
      const activeA = curveAlloc.filter(s => s.segSamples > 0);
      const pre = '[' + aInputIdx + ':' + srcAudio.index + ']aresample=48000:async=1:first_pts=0,aformat=channel_layouts=stereo,apad';
      if (activeA.length === 1) {
        const s = activeA[0];
        const atempo = atempoFilterChain(s.speed);
        graph.push(pre + ',atrim=start=' + ffFloat(s.sourceStart) + ':end=' + ffFloat(s.sourceEnd + 0.02) +
          ',asetpts=PTS-STARTPTS' + (atempo ? ',' + atempo : '') + ',aresample=48000,apad,atrim=end_sample=' + clipSamples + ',asetpts=PTS-STARTPTS' + rawPad);
      } else {
        const splitPads = activeA.map((_, j) => '[ca_in_' + k + '_' + j + ']');
        graph.push(pre + ',asplit=' + activeA.length + splitPads.join(''));
        const outPads = [];
        activeA.forEach((s, j) => {
          const outPad = '[ca_out_' + k + '_' + j + ']';
          outPads.push(outPad);
          const atempo = atempoFilterChain(s.speed);
          graph.push(splitPads[j] + 'atrim=start=' + ffFloat(s.sourceStart) + ':end=' + ffFloat(s.sourceEnd + 0.02) +
            ',asetpts=PTS-STARTPTS' + (atempo ? ',' + atempo : '') + ',aresample=48000,apad,atrim=end_sample=' + s.segSamples + ',asetpts=PTS-STARTPTS' + outPad);
        });
        graph.push(outPads.join('') + 'concat=n=' + outPads.length + ':v=0:a=1' + rawPad);
      }
    } else {
      const clipSpeed = clip.speed ?? 1;
      const atempo = Math.abs(clipSpeed - 1) > 1e-6 ? ',' + atempoFilterChain(clipSpeed) + ',aresample=48000' : '';
      graph.push('[' + aInputIdx + ':' + srcAudio.index + ']aresample=48000:async=1:first_pts=0,' +
        'aformat=channel_layouts=stereo' + atempo + ',apad,atrim=end_sample=' + clipSamples + ',asetpts=PTS-STARTPTS' + rawPad);
    }

    const fx = [];
    if ((clip.fadeIn ?? 0) > 0) fx.push('afade=t=in:st=0:d=' + ffFloat(clip.fadeIn));
    if ((clip.fadeOut ?? 0) > 0) {
      fx.push('afade=t=out:st=' + ffFloat(Math.max(0, clip.duration - clip.fadeOut)) + ':d=' + ffFloat(clip.fadeOut));
    }
    const { crossfadeIn, crossfadeOut } = resolveClipTransitionAudioWindow(edl, track, clip);
    if (crossfadeIn > 0) fx.push('afade=t=in:st=0:d=' + ffFloat(crossfadeIn) + ':curve=qsin');
    if (crossfadeOut > 0) {
      fx.push('afade=t=out:st=' + ffFloat(Math.max(0, clip.duration - crossfadeOut)) + ':d=' + ffFloat(crossfadeOut) + ':curve=qsin');
    }
    const trackGain = track.volume ?? 1;
    const clipVol = clip.volume ?? 1;
    if (clip.keyframes?.volume?.length > 0) {
      const volExpr = ffKeyframeExpr(clip.keyframes.volume, clipVol, 't', trackGain);
      fx.push('volume=\'' + volExpr + '\':eval=frame');
    } else if (Math.abs(clipVol * trackGain - 1) > 1e-6) {
      fx.push('volume=' + ffFloat(clipVol * trackGain));
    }
    if (startSample > 0) fx.push('adelay=' + startSample + 'S:all=1');
    fx.push('atrim=end_sample=' + totalSamples, 'asetpts=PTS-STARTPTS');
    const mixPad = '[amix_' + k + ']';
    graph.push(rawPad + fx.join(',') + mixPad);
    mixedPads.push(mixPad);
  }

  if (mixedPads.length === 0) {
    graph.push('[abase]anull[a]');
  } else {
    graph.push(
      '[abase]' + mixedPads.join('') + 'amix=inputs=' + (mixedPads.length + 1) +
      ':duration=first:dropout_transition=0:normalize=0,alimiter=limit=' + AUDIO_LIMITER_THRESHOLD +
      ':attack=5:release=50:level=disabled,atrim=end_sample=' + totalSamples + ',asetpts=PTS-STARTPTS[a]',
    );
  }
  return [...args, '-filter_complex', graph.join(';'), '-map', '[v]', '-map', '[a]'];
}

export function renderArguments(source, inputEdl, metadata, destination, burnCaptions = false, watermark, brandGraph = null, extraSources = new Map()) {
  return buildRenderPlan(source, inputEdl, metadata, destination, burnCaptions, watermark, brandGraph, extraSources).args;
}

function buildRenderPlan(source, inputEdl, metadata, destination, burnCaptions = false, watermark, brandGraph = null, extraSources = new Map()) {
  const edl = validateEdl(inputEdl);
  const colorLuts = [];
  const { clips, videoTrack, audioTracks, effects, asset: videoAsset, videoAssets, audioAssets } = renderTimeline(edl, {
    allowCaptions: burnCaptions,
    allowWatermark: Boolean(watermark),
    allowBrandTemplate: Boolean(brandGraph),
  });
  if (watermark && (!validWatermark(watermark) || (edl.watermarkKitId && String(watermark.kitId) !== edl.watermarkKitId))) {
    throw new Error('Invalid accepted watermark snapshot');
  }
  const video = metadata.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const timeline = Number(metadata.format?.duration);
  const videoDuration = Number(video?.duration);
  const videoOffset = Number(video?.start_time ?? 0) - Number(metadata.format?.start_time ?? 0);
  if (!video || !Number.isInteger(video.index) || !Number.isFinite(timeline) || !Number.isFinite(videoOffset)) {
    throw new Error('Invalid original video timeline');
  }
  const audio = metadata.streams.find(s => s.codec_type === 'audio');
  const audioStreamOffset = Number(audio?.start_time ?? 0) - Number(metadata.format?.start_time ?? 0);
  const audioStreamDur = Number(audio?.duration);

  const resolvedExtra = new Map();
  for (const vAsset of videoAssets.slice(1)) {
    const info = extraSources.get(vAsset.id);
    const meta = info?.metadata;
    const vStream = meta?.streams?.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const vTimeline = Number(meta?.format?.duration);
    const vOffset = Number(vStream?.start_time ?? 0) - Number(meta?.format?.start_time ?? 0);
    if (!info?.filePath || !vStream || !Number.isInteger(vStream.index) || !Number.isFinite(vTimeline) || !Number.isFinite(vOffset)) {
      throw new Error('Missing video asset timeline for ' + vAsset.id);
    }
    const aStream = meta?.streams?.find(s => s.codec_type === 'audio') ?? null;
    resolvedExtra.set(vAsset.id, {
      kind: 'video',
      filePath: info.filePath,
      videoStream: vStream,
      audioStream: aStream,
      srcFps: parseVideoFps(vStream, edl.fps),
      timeline: vTimeline,
      videoOffset: vOffset,
      videoDuration: Number(vStream.duration),
      duration: vTimeline,
      offset: aStream ? Number(aStream.start_time ?? 0) - Number(meta.format?.start_time ?? 0) : 0,
      streamDuration: aStream ? Number(aStream.duration) : 0,
    });
  }
  for (const aAsset of audioAssets) {
    const info = extraSources.get(aAsset.id);
    const meta = info?.metadata;
    const aStream = meta?.streams?.find(s => s.codec_type === 'audio');
    const aDur = Number(meta?.format?.duration);
    if (!info?.filePath || !aStream || !Number.isFinite(aDur)) {
      throw new Error('Missing audio asset timeline for ' + aAsset.id);
    }
    resolvedExtra.set(aAsset.id, { kind: 'audio', filePath: info.filePath, audioStream: aStream, duration: aDur,
      offset: Number(aStream.start_time ?? 0) - Number(meta.format?.start_time ?? 0),
      streamDuration: Number(aStream.duration) });
  }
  for (const clip of clips) {
    if (clip.assetId === videoAsset.id) {
      if (clip.in < videoOffset || clip.out > timeline || (Number.isFinite(videoDuration) && clip.out > videoOffset + videoDuration)) {
        throw new Error('Clip '+clip.id+' range outside original video timeline');
      }
    } else {
      const extra = resolvedExtra.get(clip.assetId);
      if (!extra || extra.kind !== 'video' || clip.in < extra.videoOffset || clip.out > extra.timeline ||
          (Number.isFinite(extra.videoDuration) && clip.out > extra.videoOffset + extra.videoDuration)) {
        throw new Error('Clip '+clip.id+' range outside secondary video timeline');
      }
    }
  }
  for (const track of audioTracks) {
    for (const clip of track.items) {
      if (clip.assetId === videoAsset.id) {
        if (clip.in < Math.max(0, Number.isFinite(audioStreamOffset) ? audioStreamOffset : 0) ||
            clip.out > timeline + 0.05 ||
            (Number.isFinite(audioStreamDur) && clip.out > audioStreamOffset + audioStreamDur + 0.05)) {
          throw new Error('Clip '+clip.id+' range outside original video audio timeline');
        }
      } else {
        const extra = resolvedExtra.get(clip.assetId);
        if (!extra || clip.in < 0 || clip.out > extra.duration + 0.05 ||
            (Number.isFinite(extra.streamDuration) && clip.out > extra.offset + extra.streamDuration + 0.05)) {
          throw new Error('Clip '+clip.id+' range outside imported audio/video timeline');
        }
      }
    }
  }
  const input = '[0:' + video.index + ']trim=duration=' + edl.duration + ',setpts=PTS-STARTPTS,';
  const duration = String(edl.duration);
  const hasAnyAudioItems = audioTracks.some(t => t.items.length > 0);
  const [first] = clips;
  const single = videoAssets.length === 1 && first.assetId === videoAsset.id &&
    clips.length === 1 && first.start === 0 && first.duration === edl.duration &&
    !hasAnyAudioItems &&
    !(effects?.some(e => e.item.enabled !== false)) &&
    (first.speed ?? 1) === 1 && !first.speedCurve && !clipHasTransformOrKeyframes(first) &&
    !clipHasNonDefaultAudio(first, videoTrack) && !clipHasColorGrading(first) &&
    !transitionIsActive(first.transition) && !transitionIsActive(first.exitTransition);
  if (single && Math.round(edl.duration * edl.fps) === 0) {
    throw new Error('Clip '+first.id+' is shorter than one visible output frame');
  }
  const useRawSourceForBrand = Boolean(brandGraph) && edl.layout.preset === 'gameplay_full';
  const brandInput = '[0:' + video.index + ']fps=' + edl.fps +
    ':start_time=0,tpad=stop_mode=clone:stop_duration=1,trim=duration=' + edl.duration + ',setpts=PTS-STARTPTS,';
  const singleGraph = useRawSourceForBrand
    ? brandInput + 'setsar=1,format=yuv420p[v]'
    : layoutGraph(input, edl, '[v]');
  const useLoudnorm = !brandGraph || (Boolean(audio) && edl.duration >= 3);
  const inputs = single ? ['-ss',String(first.in),'-t',duration,...inputOptions,'-i',source,
    ...(audio ? [] : ['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
    '-filter_complex',singleGraph,'-map','[v]','-map',audio ? '0:' + audio.index : '1:a:0',
    '-af','aresample=async=1:first_pts=0,atrim=duration=' + duration +
      (useLoudnorm ? ',loudnorm' : '') +
      ',aresample=48000,apad,atrim=duration=' + duration] : timelineInputs(
    source, edl, { clips, videoTrack, audioTracks, video, audio, videoAsset, extraSources: resolvedExtra }, { useRawSourceForBrand, colorLuts },
  );
  let output = '[v]';
  const fxGraph = buildEffectTracksFilter(output, edl.duration, effects, edl.resolution[0], edl.resolution[1], edl.fps);
  if (fxGraph.steps.length) {
    const graph = inputs.indexOf('-filter_complex');
    inputs[graph + 1] += ';' + fxGraph.steps.join(';');
    output = inputs[inputs.indexOf('-map') + 1] = fxGraph.outputPad;
  }
  if (brandGraph?.steps?.length) {
    const graph = inputs.indexOf('-filter_complex');
    const brandSteps = output !== '[v]' && brandGraph.steps[0].startsWith('[v]')
      ? [output + brandGraph.steps[0].slice(3), ...brandGraph.steps.slice(1)]
      : brandGraph.steps;
    inputs[graph + 1] += ';' + brandSteps.join(';');
    output = inputs[inputs.indexOf('-map') + 1] = brandGraph.outputPad;
  }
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
  let filterScriptText = null;
  const fcIndex = args.indexOf('-filter_complex');
  if (fcIndex >= 0 && args.reduce((n, arg) => n + arg.length + 3, 0) > 12000) {
    filterScriptText = args[fcIndex + 1];
    args[fcIndex] = '-/filter_complex';
    args[fcIndex + 1] = 'filtergraph.txt';
  }
  if (args.reduce((n, arg) => n + arg.length + 3, 0) > 30000) throw new Error('Render command too large; reduce clips or gaps');
  return { args, colorLuts, filterScriptText };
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
  execute = run, sourceRoot = mediaRoot, onProgress, captionWords, watermark, brandSnapshot, extraVideoSources,
} = {}) {
  const old = legacyEdit(input);
  let edl = old ? null : validateEdl(input);
  const burn = !old && captionsEnabled(edl);
  const timelinePlan = old ? null : renderTimeline(edl, {
    allowCaptions: burn && Boolean(captionWords?.length),
    allowWatermark: Boolean(watermark),
    allowBrandTemplate: Boolean(brandSnapshot),
  });
  const assetPath = old ? 'video:'+old.videoId : timelinePlan.asset.path;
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
  const extraSources = new Map();
  for (const vAsset of (timelinePlan?.videoAssets ?? []).slice(1)) {
    const vidId = /^video:([0-9a-f]{24})$/.exec(vAsset.path)?.[1];
    if (!vidId) throw new Error('EDL video asset path is invalid');
    const pre = extraVideoSources?.get(vAsset.id);
    const doc = pre ?? await Video.findOne({ _id: vidId, userId: video.userId, status: { $ne: 'deleting' } }).lean();
    if (!doc) throw new Error('EDL video asset must reference an owned available video');
    const secFile = await originalPath(doc, sourceRoot);
    const secMeta = await probe(secFile, signal, execute, inputOptions);
    extraSources.set(vAsset.id, { filePath: secFile, metadata: secMeta });
  }
  for (const aAsset of timelinePlan?.audioAssets ?? []) {
    const assetId = /^audio:([0-9a-f]{24})$/.exec(aAsset.path)?.[1];
    if (!assetId) throw new Error('EDL audio asset path is invalid');
    const doc = await Asset.findOne({ _id: assetId, userId: video.userId, kind: aAsset.kind, status: { $ne: 'deleting' } }).lean();
    if (!doc) throw new Error('EDL audio asset must reference an owned available audio asset');
    const audioFile = await originalAudioPath(doc, sourceRoot);
    const audioMeta = await probe(audioFile, signal, execute, audioInputOptions);
    extraSources.set(aAsset.id, { filePath: audioFile, metadata: audioMeta });
  }
  if (old) edl = shortEdl(old, Number(metadata.format?.duration));
  if (watermark && (!Buffer.isBuffer(watermark.png) || !watermark.png.length || watermark.png.length > 512*1024)) {
    throw new Error('Accepted watermark PNG is unavailable');
  }
  const brandGraph = brandSnapshot?.template
    ? await buildBrandTemplateVideoFilter({
      srcPad: '[v]',
      width: edl.resolution[0],
      height: edl.resolution[1],
      snapshot: brandSnapshot,
    })
    : null;
  const { args, colorLuts, filterScriptText } = buildRenderPlan(source, edl, metadata, destination, burn, watermark, brandGraph, extraSources);
  const captionFont = burn ? await resolveCaptionFont() : null;
  if (burn || watermark || brandGraph?.textFiles?.length || colorLuts.length || filterScriptText) {
    const directory = destination + '.captions';
    await mkdir(directory);
    try {
      if (burn) {
        const cues = captionCues(edl, captionWords, { primaryVideoId: video._id });
        await writeFile(path.join(directory, 'captions.ass'), makeAss(edl,cues,captionFont.family), { flag: 'wx' });
      }
      if (watermark) await writeFile(path.join(directory,'watermark.png'),watermark.png,{flag:'wx'});
      for (const item of brandGraph?.textFiles ?? []) {
        await writeFile(path.join(directory, item.file), item.content, { flag: 'wx' });
      }
      for (const lut of colorLuts) {
        await writeFile(path.join(directory, lut.filename), lut.text, { flag: 'wx' });
      }
      if (filterScriptText) {
        await writeFile(path.join(directory, 'filtergraph.txt'), filterScriptText, { flag: 'wx' });
      }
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

