import { timingSafeEqual } from 'node:crypto';

export const maxBytes = 64 * 1024 * 1024;
export const jobPath = '/v1/download';
export const workerAddress = '172.30.253.10';
export const proxyAddress = '172.30.253.2';
export const proxyUrl = 'http://' + proxyAddress + ':18888';
export const workerUrl = 'http://' + workerAddress + ':18890' + jobPath;
export const relayUrl = 'http://127.0.0.1:18891' + jobPath;
const videoId = /^[A-Za-z0-9_-]{11}$/;

export function canonicalYouTubeUrl(input) {
  if (typeof input !== 'string' || input.length > 2048 || /[\u0000-\u0020\\]/u.test(input)) return null;
  const authority = /^https:\/\/([^/?#]+)(\/[^#]*)$/u.exec(input);
  if (!authority || !['youtube.com', 'www.youtube.com', 'youtu.be'].includes(authority[1].toLowerCase())) return null;
  const url = new URL(input);
  // Use the original path so URL normalization cannot hide dot segments or aliases.
  const path = authority[2];
  const params = [...url.searchParams.entries()];
  let id;
  if (url.hostname === 'youtu.be' && params.length === 0) id = /^\/([A-Za-z0-9_-]{11})$/u.exec(path)?.[1];
  else if (url.hostname !== 'youtu.be' && params.length === 0) id = /^\/shorts\/([A-Za-z0-9_-]{11})$/u.exec(path)?.[1];
  else if (url.hostname !== 'youtu.be' && params.length === 1 && params[0][0] === 'v') {
    id = /^\/watch\?v=([A-Za-z0-9_-]{11})$/u.exec(path)?.[1];
  }
  return videoId.test(id ?? '') ? 'https://www.youtube.com/watch?v=' + id : null;
}

export function validKey(key) {
  return typeof key === 'string' && /^[a-f0-9]{64}$/u.test(key);
}

export function authorized(request, key) {
  const header = request.headers.authorization;
  const value = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
  return validKey(key) && validKey(value) && timingSafeEqual(Buffer.from(key), Buffer.from(value));
}

export async function readJob(request) {
  if (request.headers['content-type'] !== 'application/json') throw new Error('Invalid job body');
  const size = Number(request.headers['content-length']);
  if (!Number.isInteger(size) || size < 1 || size > 512) throw new Error('Invalid job size');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > size) throw new Error('Job is too large');
    chunks.push(chunk);
  }
  const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!job || Object.keys(job).length !== 1 || !job.url || canonicalYouTubeUrl(job.url) !== job.url) {
    throw new Error('Invalid canonical video URL');
  }
  return job.url;
}

export async function* exactVideoBytes(chunks, size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes) throw new Error('Invalid video size');
  let received = 0;
  for await (const chunk of chunks) {
    received += chunk.length;
    if (received > size) throw new Error('Download exceeds declared size');
    yield chunk;
  }
  if (received !== size) throw new Error('Incomplete download');
}
