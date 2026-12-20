import { useEffect, useRef, useState } from 'react';
import { assetMediaApi, videoMediaApi } from '../services/videoStream.js';
import { quantizeFilmstripWindow, quantizeWaveformRequest } from '../components/editor/timelineMedia.js';

const MAX_CLIENT_CACHE = 40;
const FILMSTRIP_DEBOUNCE_MS = 140;
const WAVEFORM_DEBOUNCE_MS = 90;
const MAX_BUSY_RETRIES = 2;

const ownerFilmstripQueues = new Map();

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function scheduleFilmstripFetch(ownerKey, task, signal) {
  const prev = ownerFilmstripQueues.get(ownerKey) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
        try {
          return await task();
        } catch (error) {
          if (signal?.aborted || error?.name === 'AbortError' || error?.status !== 429 || attempt === MAX_BUSY_RETRIES) {
            throw error;
          }
          await sleepAbortable(350 * (attempt + 1), signal);
        }
      }
      return null;
    });
  const tail = next.catch(() => {});
  ownerFilmstripQueues.set(ownerKey, tail);
  tail.finally(() => {
    if (ownerFilmstripQueues.get(ownerKey) === tail) ownerFilmstripQueues.delete(ownerKey);
  });
  return next;
}

function touchCache(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CLIENT_CACHE) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export function useClipMedia({
  token,
  userId,
  videoId,
  resourceType = 'video',
  includeFilmstrip = true,
  assetDuration,
  visStart,
  visEnd,
  srcStart,
  srcEnd,
  zoom,
  api = resourceType === 'asset' ? assetMediaApi : videoMediaApi,
}) {
  const [strip, setStrip] = useState(null);
  const [wave, setWave] = useState(null);
  const stripCacheRef = useRef(new Map());
  const waveCacheRef = useRef(new Map());
  const ownerIdentity = `${userId || ''}:${token || ''}:${resourceType}`;
  const lastOwnerRef = useRef(ownerIdentity);

  useEffect(() => {
    if (lastOwnerRef.current !== ownerIdentity) {
      lastOwnerRef.current = ownerIdentity;
      stripCacheRef.current.clear();
      waveCacheRef.current.clear();
      setStrip(null);
      setWave(null);
    }
  }, [ownerIdentity]);

  const visWidthPx = Math.max(1, (visEnd - visStart) * zoom);
  const fReq = includeFilmstrip && resourceType === 'video' && videoId && token && srcEnd > srcStart
    ? quantizeFilmstripWindow(srcStart, srcEnd, assetDuration, visWidthPx)
    : null;
  const wReq = videoId && token && srcEnd > srcStart
    ? quantizeWaveformRequest(srcStart, srcEnd, assetDuration, visWidthPx)
    : null;

  const stripKey = fReq ? `${ownerIdentity}:${videoId}:${fReq.start}:${fReq.end}:${fReq.count}` : '';
  const waveKey = wReq ? `${ownerIdentity}:${videoId}:${wReq.start}:${wReq.end}:${wReq.buckets}` : '';
  const fStart = fReq?.start;
  const fEnd = fReq?.end;
  const fCount = fReq?.count;
  const wStart = wReq?.start;
  const wEnd = wReq?.end;
  const wBuckets = wReq?.buckets;

  useEffect(() => {
    if (!stripKey || fStart == null || fEnd == null || fCount == null) {
      setStrip(null);
      return undefined;
    }
    const cached = stripCacheRef.current.get(stripKey);
    if (cached) {
      setStrip(cached);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      scheduleFilmstripFetch(
        ownerIdentity,
        () => api.filmstrip(videoId, token, { start: fStart, end: fEnd, count: fCount }, controller.signal),
        controller.signal,
      )
        .then((data) => {
          if (!data || controller.signal.aborted || lastOwnerRef.current !== ownerIdentity) return;
          touchCache(stripCacheRef.current, stripKey, data);
          setStrip(data);
        })
        .catch(() => {
          // Retain previous strip or degrade silently if aborted/busy
        });
    }, FILMSTRIP_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [stripKey, fStart, fEnd, fCount, videoId, token, api, ownerIdentity]);

  useEffect(() => {
    if (!waveKey || wStart == null || wEnd == null || wBuckets == null) {
      setWave(null);
      return undefined;
    }
    const cached = waveCacheRef.current.get(waveKey);
    if (cached) {
      setWave(cached);
      return undefined;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      api.waveform(videoId, token, { start: wStart, end: wEnd, buckets: wBuckets }, controller.signal)
        .then((data) => {
          if (controller.signal.aborted || lastOwnerRef.current !== ownerIdentity) return;
          touchCache(waveCacheRef.current, waveKey, data);
          setWave(data);
        })
        .catch(() => {
          // Degrade silently on abort/unavailable audio
        });
    }, WAVEFORM_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [waveKey, wStart, wEnd, wBuckets, videoId, token, api, ownerIdentity]);

  return { strip, wave, filmstripWindow: fReq, waveformWindow: wReq };
}
