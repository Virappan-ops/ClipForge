import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { VideoDeletionJournal } from '../../models/media.js';
import { HttpError } from '../../utils/httpError.js';
import { assertStoredPath, mediaRoot } from './videos.storage.js';

const exec = promisify(execFile);
const missing = () => new HttpError(404, 'NOT_FOUND', 'Resource not found');
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

export const MAX_WAVEFORM_BUCKETS = 4000;
export const MAX_FILMSTRIP_FRAMES = 24;
const WAVEFORM_BASE_HZ = 40;
const HIGH_RES_WAV_SLICE_SEC = 30;
const MAX_WAVEFORM_CACHE_ENTRIES = 12;
const MAX_FILMSTRIP_CACHE_ENTRIES = 48;
const FILMSTRIP_TIMEOUT_MS = 15_000;
const FILMSTRIP_GLOBAL_CONCURRENCY = 2;

const waveformCache = new Map();
const waveformInflight = new Map();
const filmstripCache = new Map();
const filmstripInflight = new Map();
const activeFilmstripUsers = new Set();
let activeFilmstripCount = 0;

function touchLru(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

export function invalidateVideoTimelineCache(userId, videoId) {
  const prefix = `${String(userId)}:${String(videoId)}:`;
  for (const cache of [waveformCache, filmstripCache]) {
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
  }
}

export function clearTimelineMediaCaches() {
  waveformCache.clear();
  filmstripCache.clear();
}

async function assertNotDeleting(video) {
  if (!video || video.status === 'deleting') throw missing();
  if (await VideoDeletionJournal.exists({ userId: video.userId, videoId: video._id })) throw missing();
}

async function openVerifiedMediaFile(filePath, expectedName) {
  if (typeof filePath !== 'string' || !filePath) throw missing();
  assertStoredPath(filePath);
  const root = path.resolve(mediaRoot);
  if (path.dirname(path.resolve(filePath)) !== root) throw missing();
  if (!expectedName || path.basename(filePath) !== expectedName) throw missing();
  let handle;
  try {
    if (path.relative(root, await realpath(root)) !== '') throw missing();
    const info = await lstat(filePath, { bigint: true });
    if (!info.isFile() || path.relative(filePath, await realpath(filePath)) !== '') throw missing();
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(info, opened) || opened.nlink !== 1n ||
        opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw missing();
    return { handle, stat: opened, size: Number(opened.size) };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (error instanceof HttpError) throw error;
    throw missing();
  }
}

async function parseWavHeader(handle, fileSize) {
  const headSize = Math.min(fileSize, 65536);
  if (headSize < 44) throw new HttpError(422, 'INVALID_AUDIO', 'Audio file is truncated');
  const buf = Buffer.allocUnsafe(headSize);
  const { bytesRead } = await handle.read(buf, 0, headSize, 0);
  if (bytesRead < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new HttpError(422, 'INVALID_AUDIO', 'Unsupported audio container');
  }
  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= bytesRead) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const bodyOffset = offset + 8;
    if (id === 'fmt ' && size >= 16 && bodyOffset + 16 <= bytesRead) {
      fmt = {
        audioFormat: buf.readUInt16LE(bodyOffset),
        channels: buf.readUInt16LE(bodyOffset + 2),
        sampleRate: buf.readUInt32LE(bodyOffset + 4),
        bitsPerSample: buf.readUInt16LE(bodyOffset + 14),
      };
    } else if (id === 'data') {
      data = {
        dataOffset: bodyOffset,
        dataSize: Math.max(0, Math.min(size, fileSize - bodyOffset)),
      };
      break;
    }
    offset = bodyOffset + size + (size % 2);
  }
  if (!fmt || !data || fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16 || fmt.channels < 1 || fmt.sampleRate < 1) {
    throw new HttpError(422, 'INVALID_AUDIO', 'Audio stream must be 16-bit PCM WAV');
  }
  const frameBytes = fmt.channels * 2;
  const totalFrames = Math.floor(data.dataSize / frameBytes);
  return {
    ...fmt,
    ...data,
    frameBytes,
    totalFrames,
    duration: totalFrames / fmt.sampleRate,
  };
}

function normalizeSampleToInt8(sample) {
  return Math.max(-127, Math.min(127, Math.round((sample / 32768) * 127)));
}

function scanBufferBuckets({ buffer, byteLength, header, startSample, totalSamples, numBuckets, mins, maxes, globalStats }) {
  const { frameBytes, channels } = header;
  let pos = 0;
  let frameOffset = 0;
  while (pos + frameBytes <= byteLength) {
    const sampleIdx = startSample + frameOffset;
    if (sampleIdx >= totalSamples) break;
    let frameMin = 32767;
    let frameMax = -32768;
    for (let ch = 0; ch < channels; ch++) {
      const s = buffer.readInt16LE(pos + ch * 2);
      if (s < frameMin) frameMin = s;
      if (s > frameMax) frameMax = s;
    }
    if (frameMin !== 0 || frameMax !== 0) globalStats.nonZero = true;
    const bucket = Math.min(numBuckets - 1, Math.floor((sampleIdx * numBuckets) / totalSamples));
    const qMin = normalizeSampleToInt8(frameMin);
    const qMax = normalizeSampleToInt8(frameMax);
    if (qMin < mins[bucket]) mins[bucket] = qMin;
    if (qMax > maxes[bucket]) maxes[bucket] = qMax;
    pos += frameBytes;
    frameOffset += 1;
  }
}

async function computeBaseWaveformPeaks(video, wavMeta, handle, signal) {
  const totalBins = Math.max(1, Math.ceil(wavMeta.duration * WAVEFORM_BASE_HZ));
  const mins = new Int8Array(totalBins).fill(127);
  const maxes = new Int8Array(totalBins).fill(-128);
  const globalStats = { nonZero: false };

  const chunkSize = 256 * 1024;
  const alignedChunk = chunkSize - (chunkSize % wavMeta.frameBytes);
  const buffer = Buffer.allocUnsafe(alignedChunk);
  let fileOffset = wavMeta.dataOffset;
  let remaining = wavMeta.totalFrames * wavMeta.frameBytes;
  let sampleCursor = 0;

  while (remaining > 0) {
    signal.throwIfAborted();
    const toRead = Math.min(alignedChunk, remaining);
    const { bytesRead } = await handle.read(buffer, 0, toRead, fileOffset);
    if (bytesRead <= 0) break;
    const usable = bytesRead - (bytesRead % wavMeta.frameBytes);
    if (usable <= 0) break;
    scanBufferBuckets({
      buffer,
      byteLength: usable,
      header: wavMeta,
      startSample: sampleCursor,
      totalSamples: wavMeta.totalFrames,
      numBuckets: totalBins,
      mins,
      maxes,
      globalStats,
    });
    fileOffset += usable;
    remaining -= usable;
    sampleCursor += usable / wavMeta.frameBytes;
  }

  for (let i = 0; i < totalBins; i++) {
    if (mins[i] > maxes[i]) {
      mins[i] = 0;
      maxes[i] = 0;
    }
  }
  return { duration: wavMeta.duration, silent: !globalStats.nonZero, totalBins, mins, maxes };
}

async function computeHighResSlicePeaks(handle, wavMeta, start, end, buckets) {
  const startSample = Math.max(0, Math.floor(start * wavMeta.sampleRate));
  const endSample = Math.min(wavMeta.totalFrames, Math.ceil(end * wavMeta.sampleRate));
  const sliceSamples = Math.max(1, endSample - startSample);
  const mins = new Int8Array(buckets).fill(127);
  const maxes = new Int8Array(buckets).fill(-128);
  const globalStats = { nonZero: false };

  const sliceBytes = sliceSamples * wavMeta.frameBytes;
  const buffer = Buffer.allocUnsafe(sliceBytes);
  const { bytesRead } = await handle.read(buffer, 0, sliceBytes, wavMeta.dataOffset + startSample * wavMeta.frameBytes);
  const usable = bytesRead - (bytesRead % wavMeta.frameBytes);
  scanBufferBuckets({
    buffer,
    byteLength: usable,
    header: wavMeta,
    startSample: 0,
    totalSamples: sliceSamples,
    numBuckets: buckets,
    mins,
    maxes,
    globalStats,
  });

  const peaks = new Array(buckets);
  for (let i = 0; i < buckets; i++) {
    const minV = mins[i] > maxes[i] ? 0 : Number((mins[i] / 127).toFixed(3));
    const maxV = mins[i] > maxes[i] ? 0 : Number((maxes[i] / 127).toFixed(3));
    peaks[i] = [minV, maxV];
  }
  return { peaks, silent: !globalStats.nonZero };
}

function downsampleCachedPeaks(cached, start, end, buckets) {
  const { duration, totalBins, mins, maxes } = cached;
  const startBin = Math.max(0, Math.floor((start / duration) * totalBins));
  const endBin = Math.min(totalBins, Math.ceil((end / duration) * totalBins));
  const spanBins = Math.max(1, endBin - startBin);
  const peaks = new Array(buckets);
  for (let i = 0; i < buckets; i++) {
    const b0 = startBin + Math.floor((i * spanBins) / buckets);
    const b1 = Math.max(b0 + 1, startBin + Math.floor(((i + 1) * spanBins) / buckets));
    let mn = 127;
    let mx = -128;
    for (let b = b0; b < Math.min(totalBins, b1); b++) {
      if (mins[b] < mn) mn = mins[b];
      if (maxes[b] > mx) mx = maxes[b];
    }
    if (mn > mx) { mn = 0; mx = 0; }
    peaks[i] = [Number((mn / 127).toFixed(3)), Number((mx / 127).toFixed(3))];
  }
  return peaks;
}

export async function getVideoWaveform(video, { start, end, buckets = 400 } = {}, signal) {
  await assertNotDeleting(video);
  if (!Number.isInteger(buckets) || buckets < 1 || buckets > MAX_WAVEFORM_BUCKETS) {
    throw new HttpError(400, 'INVALID_INPUT', `Waveform buckets must be an integer between 1 and ${MAX_WAVEFORM_BUCKETS}`);
  }
  if (!video.audioPath) {
    const fallbackDuration = Number.isFinite(video.meta?.duration) ? video.meta.duration : 0;
    return {
      available: false,
      silent: true,
      reason: 'no_audio',
      duration: fallbackDuration,
      start: 0,
      end: fallbackDuration,
      buckets: 0,
      peaks: [],
    };
  }
  const hash = video.ingest?.audioHash;
  const prefix = typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash) ? `${video._id}-${hash.slice(0, 16)}-audio.wav` : undefined;
  const opened = await openVerifiedMediaFile(video.audioPath, prefix);
  try {
    const wavMeta = await parseWavHeader(opened.handle, opened.size);
    if (wavMeta.totalFrames === 0 || wavMeta.duration <= 0) {
      return {
        available: true,
        silent: true,
        duration: 0,
        start: 0,
        end: 0,
        buckets: 0,
        peaks: [],
      };
    }

    const reqStart = start ?? 0;
    const reqEnd = end ?? wavMeta.duration;
    if (!Number.isFinite(reqStart) || !Number.isFinite(reqEnd) || reqStart < 0 || reqEnd <= reqStart) {
      throw new HttpError(400, 'INVALID_INPUT', 'Invalid waveform time range');
    }
    if (reqStart >= wavMeta.duration || reqEnd > wavMeta.duration + 0.1) {
      throw new HttpError(422, 'INVALID_RANGE', 'Waveform range is outside the audio timeline');
    }
    const clampedEnd = Math.min(wavMeta.duration, reqEnd);

    const span = clampedEnd - reqStart;
    signal?.throwIfAborted();
    const cacheKey = `${video.userId}:${video._id}:${hash || `${opened.size}:${opened.stat.mtimeMs}`}`;

    // Use direct bounded WAV byte-slice extraction for deeply zoomed slices <= 30s
    if (span <= HIGH_RES_WAV_SLICE_SEC && buckets / span > WAVEFORM_BASE_HZ) {
      const slice = await computeHighResSlicePeaks(opened.handle, wavMeta, reqStart, clampedEnd, buckets);
      await assertNotDeleting(video);
      return {
        available: true,
        silent: slice.silent,
        duration: wavMeta.duration,
        start: reqStart,
        end: clampedEnd,
        buckets,
        peaks: slice.peaks,
      };
    }

    let cached = waveformCache.get(cacheKey);
    if (!cached) {
      let pending = waveformInflight.get(cacheKey);
      if (!pending) {
        if (waveformInflight.size >= 2) throw new HttpError(429, 'WAVEFORM_BUSY', 'Wait for the current waveform requests to finish');
        const controller = new AbortController();
        const promise = computeBaseWaveformPeaks(video, wavMeta, opened.handle, controller.signal)
          .then((result) => {
            touchLru(waveformCache, cacheKey, result, MAX_WAVEFORM_CACHE_ENTRIES);
            return result;
          })
          .finally(() => {
            waveformInflight.delete(cacheKey);
          });
        pending = { promise, controller, waiters: 0 };
        waveformInflight.set(cacheKey, pending);
      }
      pending.waiters++;
      const leave = () => { if (--pending.waiters === 0) pending.controller.abort(); };
      signal?.addEventListener('abort', leave, { once: true });
      try {
        cached = await pending.promise;
        signal?.throwIfAborted();
      } finally {
        signal?.removeEventListener('abort', leave);
        if (!signal?.aborted) leave();
      }
    } else {
      touchLru(waveformCache, cacheKey, cached, MAX_WAVEFORM_CACHE_ENTRIES);
    }

    await assertNotDeleting(video);
    const peaks = downsampleCachedPeaks(cached, reqStart, clampedEnd, buckets);
    return {
      available: true,
      silent: cached.silent,
      duration: cached.duration,
      start: reqStart,
      end: clampedEnd,
      buckets,
      peaks,
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

async function probeProxyDuration(proxyPath, signal) {
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm',
    '-show_streams', '-show_format', '-of', 'json', proxyPath,
  ], { timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true, shell: false, signal });
  const info = JSON.parse(stdout);
  const videoStream = info.streams?.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const formatDur = Number(info.format?.duration);
  const streamDur = Number(videoStream?.duration);
  if (!videoStream || !Number.isFinite(formatDur) || formatDur <= 0) {
    throw new HttpError(422, 'INVALID_VIDEO', 'Proxy timeline unavailable');
  }
  return Number.isFinite(streamDur) && streamDur > 0 ? Math.min(formatDur, streamDur) : formatDur;
}

async function extractProxyFrameJpeg(proxyPath, timestampSec, signal) {
  const { stdout } = await exec('ffmpeg', [
    '-nostdin', '-v', 'error',
    '-ss', String(timestampSec),
    '-noaccurate_seek',
    '-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm',
    '-i', proxyPath,
    '-frames:v', '1',
    '-vf', 'scale=160:-2',
    '-q:v', '7',
    '-f', 'image2pipe',
    '-c:v', 'mjpeg',
    'pipe:1',
  ], {
    timeout: FILMSTRIP_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    windowsHide: true,
    shell: false,
    encoding: 'buffer',
    signal,
  });
  return stdout;
}

async function extractFilmstripFrames(video, proxyPath, timestamps, signal) {
  const frames = new Array(timestamps.length);
  let cursor = 0;
  const workerCount = Math.min(3, timestamps.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < timestamps.length) {
      const idx = cursor++;
      signal?.throwIfAborted();
      await assertNotDeleting(video);
      const t = timestamps[idx];
      const jpeg = await extractProxyFrameJpeg(proxyPath, t, signal);
      frames[idx] = {
        t,
        dataUrl: jpeg?.length ? `data:image/jpeg;base64,${jpeg.toString('base64')}` : null,
      };
    }
  });
  const results = await Promise.allSettled(workers);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return frames.filter((f) => Boolean(f?.dataUrl));
}

export async function getVideoFilmstrip(video, { start, end, count = 8 } = {}, signal) {
  await assertNotDeleting(video);
  if (!Number.isInteger(count) || count < 1 || count > MAX_FILMSTRIP_FRAMES) {
    throw new HttpError(400, 'INVALID_INPUT', `Filmstrip count must be an integer between 1 and ${MAX_FILMSTRIP_FRAMES}`);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw new HttpError(400, 'INVALID_INPUT', 'Invalid filmstrip time range');
  }
  const hash = video.ingest?.proxyHash;
  if (typeof hash !== 'string' || !/^[a-f\d]{64}$/.test(hash) || !video.proxyPath) {
    throw missing();
  }
  const proxyExpected = path.resolve(mediaRoot, `${video._id}-${hash.slice(0, 16)}-proxy.mp4`);
  if (video.proxyPath !== proxyExpected || (video.filePath && path.relative(proxyExpected, video.filePath) === '')) {
    throw missing();
  }
  const opened = await openVerifiedMediaFile(proxyExpected, `${video._id}-${hash.slice(0, 16)}-proxy.mp4`);
  await opened.handle.close().catch(() => {});

  const duration = Number.isFinite(video.meta?.duration) && video.meta.duration > 0
    ? video.meta.duration
    : await probeProxyDuration(proxyExpected, signal);

  if (start >= duration || end > duration + 0.1) {
    throw new HttpError(422, 'INVALID_RANGE', 'Filmstrip range is outside the video timeline');
  }
  const clampedEnd = Math.min(duration, end);
  const span = clampedEnd - start;
  const timestamps = Array.from({ length: count }, (_, i) =>
    Number((start + ((i + 0.5) * span) / count).toFixed(3)));

  // Reuse existing 5-frame ingest strip if exact whole-video 5-frame request matches
  if (count === 5 && start === 0 && Math.abs(clampedEnd - duration) <= 0.1 &&
      video.ingest?.thumbnailHash === hash && Array.isArray(video.stripPaths) && video.stripPaths.length === 5) {
    try {
      const reused = await Promise.all(video.stripPaths.map(async (stripPath, i) => {
        const verified = await openVerifiedMediaFile(stripPath, `${video._id}-${hash.slice(0, 16)}-strip-${i + 1}.jpg`);
        try {
          if (verified.size > 512 * 1024) throw missing();
          const bytes = await verified.handle.readFile();
          return { t: Number((duration * [0.1, 0.3, 0.5, 0.7, 0.9][i]).toFixed(3)), dataUrl: `data:image/jpeg;base64,${bytes.toString('base64')}` };
        } finally {
          await verified.handle.close();
        }
      }));
      if (reused.every((item) => item.dataUrl)) {
        return { start, end: clampedEnd, count: reused.length, duration, frames: reused, source: 'strip' };
      }
    } catch {
      // Fall back to bounded proxy extraction if strip file is missing
    }
  }

  const cacheKey = `${video.userId}:${video._id}:${hash}:${start.toFixed(2)}:${clampedEnd.toFixed(2)}:${count}`;
  const hit = filmstripCache.get(cacheKey);
  if (hit) {
    await assertNotDeleting(video);
    touchLru(filmstripCache, cacheKey, hit, MAX_FILMSTRIP_CACHE_ENTRIES);
    return hit;
  }

  signal?.throwIfAborted();
  let entry = filmstripInflight.get(cacheKey);
  if (!entry) {
    const owner = String(video.userId);
    if (activeFilmstripCount >= FILMSTRIP_GLOBAL_CONCURRENCY || activeFilmstripUsers.has(owner)) {
      throw new HttpError(429, 'FILMSTRIP_BUSY', 'Wait for the current filmstrip request to finish');
    }
    activeFilmstripCount += 1;
    activeFilmstripUsers.add(owner);
    const internalController = new AbortController();
    const boundedSignal = AbortSignal.any([internalController.signal, AbortSignal.timeout(FILMSTRIP_TIMEOUT_MS)]);

    const promise = extractFilmstripFrames(video, proxyExpected, timestamps, boundedSignal)
      .then((frames) => {
        const result = { start, end: clampedEnd, count: frames.length, duration, frames, source: 'proxy' };
        touchLru(filmstripCache, cacheKey, result, MAX_FILMSTRIP_CACHE_ENTRIES);
        return result;
      })
      .finally(() => {
        activeFilmstripCount = Math.max(0, activeFilmstripCount - 1);
        activeFilmstripUsers.delete(owner);
        filmstripInflight.delete(cacheKey);
      });
    entry = { promise, controller: internalController, waiters: 0 };
    filmstripInflight.set(cacheKey, entry);
  }

  entry.waiters += 1;
  let result;
  try {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    if (signal) {
      result = await new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        entry.promise.then(
          (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
          (err) => { signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
    } else {
      result = await entry.promise;
    }
  } finally {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0) entry.controller.abort();
  }
  await assertNotDeleting(video);
  return result;
}
