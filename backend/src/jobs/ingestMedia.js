import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Video } from '../models/media.js';
import { assertStoredPath, mediaRoot } from '../modules/videos/videos.storage.js';

async function run(program, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { shell: false, windowsHide: true, signal });
    let stdout = '';
    let stderr = '', failure;
    child.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.length > 2_000_000) { failure = new Error('Ingest probe output too large'); child.kill(); } });
    child.stderr.on('data', (chunk) => { stderr += chunk; if (stderr.length > 200_000) stderr = stderr.slice(-200_000); });
    child.once('error', error => { failure = error; });
    child.once('close', (code) => !failure && code === 0 ? resolve(stdout) :
      reject(failure ?? new Error(`${program} exited ${code}: ${stderr.slice(-1000)}`)));
  });
}

async function fileExists(filePath) {
  assertStoredPath(filePath);
  try { return (await stat(filePath)).isFile(); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function sourceFingerprint(video, signal) {
  assertStoredPath(video.filePath);
  const info = await stat(video.filePath);
  if (!info.isFile()) throw new Error('Ingest source is not a regular file');
  const old = video.ingest?.source;
  if (old?.sha256 && old.size === info.size && old.mtimeMs === info.mtimeMs) return old;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(video.filePath, { signal })) hash.update(chunk);
  return { sha256: hash.digest('hex'), size: info.size, mtimeMs: info.mtimeMs };
}

function outputPath(video, source, name, extension) {
  const filePath = path.join(mediaRoot, `${video._id}-${source.sha256.slice(0, 16)}-${name}.${extension}`);
  assertStoredPath(filePath);
  return filePath;
}

async function writeOutput(destination, args, signal, execute) {
  assertStoredPath(destination);
  const temporary = path.join(mediaRoot, `${randomUUID()}.part${path.extname(destination)}`);
  assertStoredPath(temporary);
  let failure;
  try {
    await execute('ffmpeg', [...args, temporary], signal);
    if (!await fileExists(temporary)) throw new Error('FFmpeg output is missing');
    await rename(temporary, destination);
  } catch (error) { failure = error; }
  try { await unlink(temporary); } catch (error) {
    if (error.code !== 'ENOENT') failure = failure ?
      new AggregateError([failure, error], 'Ingest failed and temporary file cleanup failed') : error;
  }
  if (failure) throw failure;
}

function probeMeta(data, size) {
  const stream = data.streams?.find((item) => item.codec_type === 'video');
  const duration = Number(data.format?.duration);
  if (!stream || !Number.isFinite(duration) || duration <= 0) throw new Error('Ingest probe found invalid video');
  const [numerator, denominator] = (stream.avg_frame_rate || stream.r_frame_rate || '0/1').split('/').map(Number);
  return { duration, fps: denominator ? numerator / denominator : 0,
    width: stream.width, height: stream.height, vcodec: stream.codec_name,
    acodec: data.streams.find((item) => item.codec_type === 'audio')?.codec_name, size };
}

function materialMismatch(previous, next) {
  return Math.abs(previous.duration - next.duration) > 0.25 ||
    Math.abs(previous.fps - next.fps) > 0.1 || previous.width !== next.width ||
    previous.height !== next.height || previous.vcodec !== next.vcodec ||
    previous.acodec !== next.acodec || previous.size !== next.size;
}

async function saveVideo(video, set) {
  const result = await Video.updateOne({ _id: video._id, userId: video.userId,
    status: { $ne: 'deleting' } }, { $set: set });
  if (result.matchedCount !== 1) throw new Error('Video changed or deletion started during ingest');
}

export async function ingestStep(video, step, { signal, verify = async () => {}, execute = run } = {}) {
  await verify();
  const source = await sourceFingerprint(video, signal);
  if (step === 'probe') {
    const raw = await execute('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json',
      video.filePath], signal);
    const next = probeMeta(JSON.parse(raw), source.size);
    if (materialMismatch(video.meta, next)) {
      console.error(`Ingest probe discrepancy for video ${video._id}: ${JSON.stringify({ validated: video.meta, probed: next })}`);
      throw new Error('Ingest probe differs from validated upload metadata; manual review required');
    }
    await verify();
    await saveVideo(video, { 'ingest.source': source, 'ingest.probe': next });
    return { meta: next, source };
  }
  if (!video.ingest?.source || source.sha256 !== video.ingest.source.sha256) {
    throw new Error('Source changed after probe; ingest needs review');
  }
  if (step === 'thumbnail') {
    const duration = video.meta.duration;
    const frames = [0.1, 0.3, 0.5, 0.7, 0.9];
    const thumbPath = outputPath(video, source, 'thumb', 'jpg');
    const stripPaths = frames.map((_, index) => outputPath(video, source, `strip-${index + 1}`, 'jpg'));
    const destinations = [thumbPath, ...stripPaths];
    for (let index = 0; index < destinations.length; index++) {
      await verify();
      if (!await fileExists(destinations[index])) {
        const seconds = (duration * (index === 0 ? 0.1 : frames[index - 1])).toFixed(3);
        await writeOutput(destinations[index], ['-v', 'error', '-y', '-ss', seconds, '-i', video.filePath,
          '-frames:v', '1', '-f', 'image2'], signal, execute);
      }
    }
    await verify();
    await saveVideo(video, { thumbPath, stripPaths,
      'ingest.thumbnailHash': source.sha256 });
    return { thumbPath, stripPaths };
  }
  if (step === 'proxy') {
    const proxyPath = outputPath(video, source, 'proxy', 'mp4');
    if (!await fileExists(proxyPath)) await writeOutput(proxyPath, ['-v', 'error', '-y', '-i', video.filePath,
      '-vf', 'scale=-2:720', '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-movflags', '+faststart'], signal, execute);
    await verify();
    await saveVideo(video, { proxyPath, 'ingest.proxyHash': source.sha256 });
    return { proxyPath };
  }
  if (step === 'audio') {
    const audioPath = outputPath(video, source, 'audio', 'wav');
    if (!await fileExists(audioPath)) await writeOutput(audioPath, ['-v', 'error', '-y', '-i', video.filePath,
      '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le'], signal, execute);
    await verify();
    await saveVideo(video, { audioPath, 'ingest.audioHash': source.sha256 });
    return { audioPath };
  }
  throw new Error('Unknown ingest step');
}
