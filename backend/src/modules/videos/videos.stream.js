import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { VideoDeletionJournal } from '../../models/media.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { HttpError } from '../../utils/httpError.js';
import { verifyPlaybackStreamRequest } from './videos.playback.js';
import { mediaRoot } from './videos.storage.js';

const missing = () => new HttpError(404, 'NOT_FOUND', 'Resource not found');
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const MAX_OPEN_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;

const audioMimeTypes = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
]);

export function createStreamAuth(resourceType = 'video') {
  return async function streamAuth(request, response, next) {
    const authHeader = request.get('authorization');
    if (authHeader) {
      return requireAuth(request, response, (error) => next(error?.status === 401 ? missing() : error));
    }
    const ticket = request.query?.ticket;
    if (typeof ticket === 'string') {
      try {
        const verified = await verifyPlaybackStreamRequest(ticket, request.params.id, { resourceType });
        if (!verified) return next(missing());
        request.user = verified.user;
        response.locals.resource = resourceType === 'asset' ? verified.asset : verified.video;
        request.playbackStreamTicket = true;
        return next();
      } catch {
        return next(missing());
      }
    }
    return next(missing());
  };
}

export const requireStreamAuth = createStreamAuth('video');
export const requireAssetStreamAuth = createStreamAuth('asset');

async function openCanonicalFile(targetPath) {
  const root = path.resolve(mediaRoot);
  if (typeof targetPath !== 'string' || !targetPath || path.dirname(path.resolve(targetPath)) !== root) {
    throw missing();
  }
  let handle;
  try {
    if (path.relative(root, await realpath(root)) !== '') throw missing();
    const info = await lstat(targetPath, { bigint: true });
    if (!info.isFile() || path.relative(targetPath, await realpath(targetPath)) !== '') throw missing();
    handle = await open(targetPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(info, opened) || opened.nlink !== 1n ||
        opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw missing();
    return { handle, size: Number(opened.size) };
  } catch {
    await handle?.close();
    throw missing();
  }
}

async function openProxy(video) {
  const hash = video.ingest?.proxyHash;
  if (video.status === 'deleting' || typeof hash !== 'string' || !/^[a-f\d]{64}$/.test(hash)) throw missing();
  if (await VideoDeletionJournal.exists({ userId: video.userId, videoId: video._id })) throw missing();
  const proxy = path.resolve(mediaRoot, `${video._id}-${hash.slice(0, 16)}-proxy.mp4`);
  if (video.proxyPath !== proxy || (video.filePath && path.relative(proxy, video.filePath) === '')) throw missing();
  return openCanonicalFile(proxy);
}

async function openAudioAsset(asset) {
  if (!asset || asset.status === 'deleting' || !['audio', 'sfx'].includes(asset.kind)) throw missing();
  const opened = await openCanonicalFile(asset.path);
  const contentType = audioMimeTypes.get(path.extname(asset.path).toLowerCase()) || 'application/octet-stream';
  return { ...opened, contentType };
}

async function openThumbnail(video) {
  if (!video || video.status === 'deleting' || !video.thumbPath) throw missing();
  if (await VideoDeletionJournal.exists({ userId: video.userId, videoId: video._id })) throw missing();
  const hash = video.ingest?.thumbnailHash;
  if (typeof hash === 'string' && /^[a-f\d]{64}$/.test(hash)) {
    const expected = path.resolve(mediaRoot, `${video._id}-${hash.slice(0, 16)}-thumb.jpg`);
    if (video.thumbPath !== expected) throw missing();
  }
  return openCanonicalFile(video.thumbPath);
}

function byteRange(header, size, { capOpenEnd = false } = {}) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!parts || (!parts[1] && !parts[2]) || size === 0) return null;
  const last = BigInt(size - 1);
  if (!parts[1]) {
    const length = BigInt(parts[2]);
    if (length === 0n) return null;
    return { start: length > last ? 0 : size - Number(length), end: size - 1 };
  }
  const start = BigInt(parts[1]);
  let end = parts[2] ? BigInt(parts[2]) : last;
  if (start > last || end < start) return null;
  if (capOpenEnd && !parts[2]) {
    const capped = start + BigInt(MAX_OPEN_RANGE_CHUNK_BYTES - 1);
    if (capped < end) end = capped;
  }
  return { start: Number(start), end: Number(end > last ? last : end) };
}

async function streamOpenedRange(handle, size, contentType, request, response) {
  try {
    const header = request.get('range');
    const range = header === undefined
      ? undefined
      : byteRange(header, size, { capOpenEnd: Boolean(request.playbackStreamTicket) });
    response.set({
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-store',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    if (range === null) return response.status(416).set('Content-Range', `bytes */${size}`).end();
    if (range) response.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    response.set({ 'Content-Type': contentType,
      'Content-Length': String(range ? range.end - range.start + 1 : size) });
    if (request.method === 'HEAD' || size === 0) return response.end();
    if (request.aborted || request.destroyed || response.socket?.destroyed || response.destroyed || response.closed || response.writableEnded) {
      return undefined;
    }
    try {
      await pipeline(handle.createReadStream(range), response);
    } catch (error) {
      const disconnected = request.aborted || request.destroyed || response.socket?.destroyed || response.destroyed || response.closed;
      if (!disconnected || !['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'ERR_STREAM_UNABLE_TO_PIPE'].includes(error.code)) {
        throw error;
      }
    }
  } finally {
    await handle.close();
  }
  return undefined;
}

export async function streamVideoProxy(request, response) {
  const { handle, size } = await openProxy(response.locals.resource);
  return streamOpenedRange(handle, size, 'video/mp4', request, response);
}

export async function streamAudioAsset(request, response) {
  const { handle, size, contentType } = await openAudioAsset(response.locals.resource);
  return streamOpenedRange(handle, size, contentType, request, response);
}

export async function streamVideoThumbnail(request, response) {
  const { handle, size } = await openThumbnail(response.locals.resource);
  return streamOpenedRange(handle, size, 'image/jpeg', request, response);
}
