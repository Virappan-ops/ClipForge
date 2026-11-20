import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { requireAuth } from '../../middleware/requireAuth.js';
import { HttpError } from '../../utils/httpError.js';
import { mediaRoot } from './videos.storage.js';

const missing = () => new HttpError(404, 'NOT_FOUND', 'Resource not found');
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

export function requireStreamAuth(request, response, next) {
  return requireAuth(request, response, (error) => next(error?.status === 401 ? missing() : error));
}

async function openProxy(video) {
  const hash = video.ingest?.proxyHash;
  if (video.status === 'deleting' || typeof hash !== 'string' || !/^[a-f\d]{64}$/.test(hash)) throw missing();
  const proxy = path.resolve(mediaRoot, `${video._id}-${hash.slice(0, 16)}-proxy.mp4`);
  if (video.proxyPath !== proxy || (video.filePath && path.relative(proxy, video.filePath) === '')) throw missing();
  const root = path.resolve(mediaRoot);
  let handle;
  try {
    if (path.relative(root, await realpath(root)) !== '') throw missing();
    const info = await lstat(proxy, { bigint: true });
    if (!info.isFile() || path.relative(proxy, await realpath(proxy)) !== '') throw missing();
    handle = await open(proxy, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(info, opened) || opened.nlink !== 1n ||
        opened.size > BigInt(Number.MAX_SAFE_INTEGER)) throw missing();
    return { handle, size: Number(opened.size) };
  } catch {
    await handle?.close();
    throw missing();
  }
}

function byteRange(header, size) {
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!parts || (!parts[1] && !parts[2]) || size === 0) return null;
  const last = BigInt(size - 1);
  if (!parts[1]) {
    const length = BigInt(parts[2]);
    if (length === 0n) return null;
    return { start: length > last ? 0 : size - Number(length), end: size - 1 };
  }
  const start = BigInt(parts[1]);
  const end = parts[2] ? BigInt(parts[2]) : last;
  if (start > last || end < start) return null;
  return { start: Number(start), end: Number(end > last ? last : end) };
}

export async function streamVideoProxy(request, response) {
  const { handle, size } = await openProxy(response.locals.resource);
  try {
    const header = request.get('range');
    const range = header === undefined ? undefined : byteRange(header, size);
    response.set({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store' });
    if (range === null) return response.status(416).set('Content-Range', `bytes */${size}`).end();
    if (range) response.status(206).set('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
    response.set({ 'Content-Type': 'video/mp4',
      'Content-Length': String(range ? range.end - range.start + 1 : size) });
    if (request.method === 'HEAD' || size === 0) return response.end();
    await pipeline(handle.createReadStream({ ...range, autoClose: false }), response);
  } finally {
    await handle.close();
  }
}
