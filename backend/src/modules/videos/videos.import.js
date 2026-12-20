import { HttpError } from '../../utils/httpError.js';
import { maxBytes, relayUrl, validKey } from '../../../../scripts/t20-downloader/protocol.mjs';
import { saveImportedVideo } from './videos.storage.js';

export function urlImportEnabled() {
  return process.env.ALLOW_URL_DOWNLOAD === 'true';
}

export async function downloadUrlVideo(url, signal, userId) {
  const key = process.env.URL_IMPORT_KEY;
  if (!validKey(key)) throw new HttpError(503, 'IMPORT_UNAVAILABLE', 'URL import is unavailable. Upload a file instead.');
  const abort = new AbortController();
  const deadline = AbortSignal.any([signal, abort.signal, AbortSignal.timeout(110_000)]);
  try {
    const result = await fetch(relayUrl, { method: 'POST', signal: deadline, redirect: 'error',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
    if (result.status === 429) throw new HttpError(429, 'IMPORT_BUSY', 'Another URL import is in progress.');
    if (result.status === 422) throw new HttpError(422, 'IMPORT_REJECTED', 'This video could not be imported. Upload a file instead.');
    const size = Number(result.headers.get('content-length'));
    if (!result.ok || !Number.isSafeInteger(size) || size < 1 || size > maxBytes ||
      result.headers.get('content-type') !== 'video/mp4' || !result.body) throw new Error('Invalid download response');
    return await saveImportedVideo(result.body, size, deadline, userId);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, 'IMPORT_FAILED', 'URL import failed. Upload a file instead.');
  } finally {
    abort.abort();
  }
}
