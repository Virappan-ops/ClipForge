import { clamp } from './timeline.js';
import { outputOffsetToSourceOffset } from '../../../../shared/edl/timing.mjs';
import { mediaRef as parseMediaRef, videoId as parseVideoId } from './preview.js';

export const MAX_CLIENT_WAVEFORM_BUCKETS = 4000;
export const MAX_CLIENT_FILMSTRIP_FRAMES = 24;
export const MAX_CANVAS_WIDTH_PX = 2048;

export function assetVideoId(edl, item) {
  if (!edl?.assets || !item?.assetId) return '';
  const asset = edl.assets.find((a) => a.id === item.assetId);
  return parseVideoId(asset) || '';
}

export function assetMediaRef(edl, item) {
  if (!edl?.assets || !item?.assetId) return null;
  const asset = edl.assets.find((a) => a.id === item.assetId);
  return parseMediaRef(asset);
}

export function visibleClipWindow(clip, viewStartSec, viewEndSec) {
  const clipStart = clip.start;
  const clipEnd = clip.start + clip.duration;
  const visStart = Math.max(clipStart, viewStartSec);
  const visEnd = Math.min(clipEnd, viewEndSec);
  if (visEnd <= visStart) return null;

  let srcStart;
  let srcEnd;
  if (clip.speedCurve && Number.isFinite(clip.out)) {
    srcStart = Math.max(0, clip.in + outputOffsetToSourceOffset(clip, visStart - clipStart).srcOffset);
    srcEnd = Math.max(srcStart, Math.min(clip.out, clip.in + outputOffsetToSourceOffset(clip, visEnd - clipStart).srcOffset));
  } else {
    const speed = clip.speed ?? 1;
    srcStart = Math.max(0, clip.in + (visStart - clipStart) * speed);
    srcEnd = Math.max(srcStart, Math.min(clip.out, clip.in + (visEnd - clipStart) * speed));
  }
  if (srcEnd <= srcStart) return null;

  return {
    visStart,
    visEnd,
    offsetInClipSec: visStart - clipStart,
    visDurationSec: visEnd - visStart,
    srcStart,
    srcEnd,
  };
}

export function quantizeFilmstripWindow(srcStart, srcEnd, assetDuration, visWidthPx) {
  const rawSpan = Math.max(0.05, srcEnd - srcStart);
  const count = clamp(Math.ceil(visWidthPx / 88), 2, MAX_CLIENT_FILMSTRIP_FRAMES);
  // Quantize step to ~10% of visible span (min 0.25s) so small scrolls reuse cached strips
  const quantum = Math.max(0.25, Number((rawSpan / 8).toFixed(2)));
  const qStart = Math.max(0, Math.floor(srcStart / quantum) * quantum);
  const qEnd = Math.min(
    Number.isFinite(assetDuration) && assetDuration > 0 ? assetDuration : srcEnd,
    Math.max(qStart + 0.1, Math.ceil(srcEnd / quantum) * quantum),
  );
  return {
    start: Number(qStart.toFixed(2)),
    end: Number(qEnd.toFixed(2)),
    count,
  };
}

export function quantizeWaveformRequest(srcStart, srcEnd, assetDuration, visWidthPx) {
  const buckets = clamp(Math.round(visWidthPx / 2), 24, MAX_CLIENT_WAVEFORM_BUCKETS);
  const quantum = Math.max(0.25, Number(((srcEnd - srcStart) / 10).toFixed(2)));
  const qStart = Math.max(0, Math.floor(srcStart / quantum) * quantum);
  const qEnd = Math.min(
    Number.isFinite(assetDuration) && assetDuration > 0 ? assetDuration : srcEnd,
    Math.max(qStart + 0.1, Math.ceil(srcEnd / quantum) * quantum),
  );
  return {
    start: Number(qStart.toFixed(2)),
    end: Number(qEnd.toFixed(2)),
    buckets,
  };
}

export function drawWaveformCanvas(canvas, waveform, widthPx, heightPx, color) {
  if (!canvas || widthPx <= 0 || heightPx <= 0) return;
  const targetWidth = Math.max(1, Math.min(MAX_CANVAS_WIDTH_PX, Math.round(widthPx)));
  if (canvas.width !== targetWidth) canvas.width = targetWidth;
  if (canvas.height !== heightPx) canvas.height = heightPx;

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, targetWidth, heightPx);
  const midY = heightPx / 2;

  const peaks = waveform?.peaks;
  if (!waveform?.available || !Array.isArray(peaks) || peaks.length === 0) {
    ctx.strokeStyle = color || 'currentColor';
    ctx.globalAlpha = 0.25;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(targetWidth, midY);
    ctx.stroke();
    return;
  }

  ctx.fillStyle = color || 'currentColor';
  ctx.globalAlpha = waveform.silent ? 0.25 : 0.72;
  const barStep = targetWidth / peaks.length;
  const barWidth = Math.max(1, Math.ceil(barStep * 0.75));
  for (let i = 0; i < peaks.length; i++) {
    const [mn, mx] = peaks[i];
    const amp = Math.max(Math.abs(mn), Math.abs(mx));
    const h = Math.max(1, amp * (heightPx * 0.85));
    const x = Math.floor(i * barStep);
    ctx.fillRect(x, midY - h / 2, barWidth, h);
  }
}
