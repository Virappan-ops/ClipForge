export const MIN_CLIP_SPEED = 0.25;
export const MAX_CLIP_SPEED = 8;
export const MAX_CURVE_POINTS = 8;
export const MAX_CURVE_SEGMENTS = 24;
export const TIMING_TOLERANCE_SEC = 1e-5;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function validateSpeedValue(speed) {
  if (!Number.isFinite(speed) || speed < MIN_CLIP_SPEED || speed > MAX_CLIP_SPEED) {
    throw new Error(`Speed must be between ${MIN_CLIP_SPEED}x and ${MAX_CLIP_SPEED}x`);
  }
  return speed;
}

export function normalizeSpeedCurve(curve, sourceSpan) {
  if (!curve) return null;
  if (!Number.isFinite(sourceSpan) || sourceSpan <= 0) {
    throw new Error('Clip source span must be positive');
  }
  const { points, ease = 'linear' } = curve;
  if (!['linear', 'easeInOut'].includes(ease)) {
    throw new Error('Unsupported speed curve interpolation');
  }
  if (!Array.isArray(points) || points.length < 2 || points.length > MAX_CURVE_POINTS) {
    throw new Error(`Speed curve requires 2 to ${MAX_CURVE_POINTS} control points`);
  }
  const normalized = points.map((pt) => {
    if (!pt || !Number.isFinite(pt.t) || pt.t < 0 || !Number.isFinite(pt.v)) {
      throw new Error('Invalid speed curve point');
    }
    validateSpeedValue(pt.v);
    return { t: pt.t, v: pt.v };
  });
  for (let i = 1; i < normalized.length; i++) {
    if (normalized[i].t <= normalized[i - 1].t + 1e-6) {
      throw new Error('Speed curve points must have strictly increasing timestamps');
    }
  }
  if (Math.abs(normalized[0].t) > 1e-5 || Math.abs(normalized.at(-1).t - sourceSpan) > 1e-4) {
    throw new Error('Speed curve endpoints must span the clip source range');
  }
  normalized[0].t = 0;
  normalized[normalized.length - 1].t = sourceSpan;
  return { ease, points: normalized };
}

export function evaluateRawCurveSpeed(curve, u, sourceSpan) {
  const safeU = clamp(u, 0, sourceSpan);
  const { points, ease = 'linear' } = curve;
  if (safeU <= points[0].t) return points[0].v;
  if (safeU >= points.at(-1).t) return points.at(-1).v;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (safeU <= b.t) {
      const span = b.t - a.t;
      const rawAlpha = span > 0 ? clamp((safeU - a.t) / span, 0, 1) : 0;
      const alpha = ease === 'easeInOut'
        ? rawAlpha * rawAlpha * (3 - 2 * rawAlpha)
        : rawAlpha;
      return clamp(a.v + (b.v - a.v) * alpha, MIN_CLIP_SPEED, MAX_CLIP_SPEED);
    }
  }
  return points.at(-1).v;
}

export function compileClipTiming(clip) {
  const sourceSpan = clip.out - clip.in;
  if (!Number.isFinite(sourceSpan) || sourceSpan <= 0) {
    throw new Error('Invalid clip source range');
  }
  if (!clip.speedCurve) {
    const speed = validateSpeedValue(clip.speed ?? 1);
    const duration = sourceSpan / speed;
    return {
      sourceSpan,
      duration,
      isVariable: false,
      continuousDuration: duration,
      maxApproximationErrorSec: 0,
      segments: [{
        srcOffsetStart: 0,
        srcOffsetEnd: sourceSpan,
        outOffsetStart: 0,
        outOffsetEnd: duration,
        speed,
      }],
    };
  }

  const curve = normalizeSpeedCurve(clip.speedCurve, sourceSpan);
  // A trim retains the original effective segment speeds and cut positions.
  // Resampling a cropped easing curve would move already-synchronized frames.
  if (clip.speedCurve.segments !== undefined) {
    const saved = clip.speedCurve.segments;
    if (!Array.isArray(saved) || !saved.length || saved.length > MAX_CURVE_SEGMENTS) throw new Error('Invalid sliced speed segments');
    let src = 0, out = 0;
    const segments = saved.map(({ t, v }) => {
      validateSpeedValue(v);
      if (!Number.isFinite(t) || t <= src || t > sourceSpan + 1e-7) throw new Error('Invalid sliced speed interval');
      const segment = { srcOffsetStart: src, srcOffsetEnd: t, outOffsetStart: out, outOffsetEnd: out + (t-src)/v, speed: v };
      src = t;
      out = segment.outOffsetEnd;
      return segment;
    });
    if (Math.abs(src-sourceSpan) > 1e-7) throw new Error('Incomplete sliced speed intervals');
    return { sourceSpan, duration: out, isVariable: segments.length > 1, segments };
  }
  const minV = Math.min(...curve.points.map((p) => p.v));
  const maxV = Math.max(...curve.points.map((p) => p.v));
  if (maxV - minV <= 1e-6) {
    const speed = clamp(curve.points[0].v, MIN_CLIP_SPEED, MAX_CLIP_SPEED);
    const duration = sourceSpan / speed;
    return {
      sourceSpan,
      duration,
      isVariable: false,
      continuousDuration: duration,
      maxApproximationErrorSec: 0,
      segments: [{
        srcOffsetStart: 0,
        srcOffsetEnd: sourceSpan,
        outOffsetStart: 0,
        outOffsetEnd: duration,
        speed,
      }],
    };
  }

  // Allocate bounded micro-segments proportional to interval length and speed slope.
  const intervals = [];
  for (let i = 0; i < curve.points.length - 1; i++) {
    const a = curve.points[i];
    const b = curve.points[i + 1];
    intervals.push({
      start: a.t,
      end: b.t,
      len: b.t - a.t,
      weight: (b.t - a.t) * (0.25 + Math.abs(b.v - a.v)),
      counts: 1,
    });
  }
  let remaining = Math.max(0, MAX_CURVE_SEGMENTS - intervals.length);
  const totalWeight = intervals.reduce((acc, item) => acc + item.weight, 0);
  if (remaining > 0 && totalWeight > 0) {
    const extras = intervals.map((item) => Math.floor((item.weight / totalWeight) * remaining));
    for (let i = 0; i < intervals.length; i++) {
      intervals[i].counts += extras[i];
      remaining -= extras[i];
    }
    const order = intervals
      .map((item, idx) => ({ idx, rem: (item.weight / totalWeight) * remaining - Math.floor((item.weight / totalWeight) * remaining), w: item.weight }))
      .sort((a, b) => b.rem - a.rem || b.w - a.w);
    for (let k = 0; k < remaining; k++) {
      intervals[order[k % order.length].idx].counts += 1;
    }
  }

  const segments = [];
  let outCursor = 0;
  for (const interval of intervals) {
    const step = interval.len / interval.counts;
    for (let s = 0; s < interval.counts; s++) {
      const srcOffsetStart = interval.start + s * step;
      const srcOffsetEnd = s === interval.counts - 1 ? interval.end : interval.start + (s + 1) * step;
      const mid = (srcOffsetStart + srcOffsetEnd) / 2;
      const speed = Number(evaluateRawCurveSpeed(curve, mid, sourceSpan).toFixed(4));
      const segDuration = (srcOffsetEnd - srcOffsetStart) / speed;
      const outOffsetStart = outCursor;
      outCursor += segDuration;
      segments.push({
        srcOffsetStart,
        srcOffsetEnd,
        outOffsetStart,
        outOffsetEnd: outCursor,
        speed,
      });
    }
  }

  // Reference 240-step continuous midpoint quadrature for quantified approximation bound.
  const refSteps = 240;
  const refStep = sourceSpan / refSteps;
  let continuousDuration = 0;
  for (let i = 0; i < refSteps; i++) {
    const u = (i + 0.5) * refStep;
    continuousDuration += refStep / evaluateRawCurveSpeed(curve, u, sourceSpan);
  }

  return {
    sourceSpan,
    duration: outCursor,
    isVariable: segments.length > 1,
    continuousDuration,
    maxApproximationErrorSec: Math.abs(outCursor - continuousDuration),
    segments,
  };
}

export function outputOffsetToSourceOffset(clip, outOffset) {
  const { sourceSpan, duration, segments } = compileClipTiming(clip);
  const clampedOut = clamp(outOffset, 0, duration);
  if (clampedOut <= 0) return { srcOffset: 0, speed: segments[0].speed };
  if (clampedOut >= duration) return { srcOffset: sourceSpan, speed: segments.at(-1).speed };
  for (const seg of segments) {
    if (clampedOut <= seg.outOffsetEnd) {
      const ratio = seg.outOffsetEnd > seg.outOffsetStart
        ? (clampedOut - seg.outOffsetStart) / (seg.outOffsetEnd - seg.outOffsetStart)
        : 0;
      return {
        srcOffset: seg.srcOffsetStart + ratio * (seg.srcOffsetEnd - seg.srcOffsetStart),
        speed: seg.speed,
      };
    }
  }
  return { srcOffset: sourceSpan, speed: segments.at(-1).speed };
}

// Keep legacy persisted timings. For freshly authored linear ramps the
// integral of 1 / speed is exact at logarithmically spaced speed boundaries.
export function prepareSpeedCurve(clip) {
  const curve = clip.speedCurve;
  const compiled = compileClipTiming(clip);
  if (curve.ease === 'easeInOut' || !compiled.isVariable || curve.segments) return curve;
  const segments = [];
  for (let i = 1; i < curve.points.length; i++) {
    const a = curve.points[i-1], b = curve.points[i];
    const count = compiled.segments.filter(s => s.srcOffsetStart >= a.t && s.srcOffsetStart < b.t).length;
    let prev = a.v;
    for (let j = 1; j <= count; j++) {
      const v = a.v * (b.v/a.v) ** (j/count);
      const fraction = a.v === b.v ? j/count : (v-a.v)/(b.v-a.v);
      const t = j === count ? b.t : a.t + fraction*(b.t-a.t);
      const speed = Math.abs(v-prev) < 1e-9 ? prev : (v-prev)/Math.log1p((v-prev)/prev);
      segments.push({ t, v: clamp(speed, MIN_CLIP_SPEED, MAX_CLIP_SPEED) });
      prev = v;
    }
  }
  return { ...curve, segments };
}

export function sourceOffsetToOutputOffset(clip, srcOffset, timing = compileClipTiming(clip)) {
  const { sourceSpan, duration, segments } = timing;
  const clampedSrc = clamp(srcOffset, 0, sourceSpan);
  if (clampedSrc <= 0) return 0;
  if (clampedSrc >= sourceSpan) return duration;
  for (const seg of segments) {
    if (clampedSrc <= seg.srcOffsetEnd) {
      const ratio = seg.srcOffsetEnd > seg.srcOffsetStart
        ? (clampedSrc - seg.srcOffsetStart) / (seg.srcOffsetEnd - seg.srcOffsetStart)
        : 0;
      return seg.outOffsetStart + ratio * (seg.outOffsetEnd - seg.outOffsetStart);
    }
  }
  return duration;
}

export function outputTimeToSourceTime(clip, timelineTime) {
  const { srcOffset, speed } = outputOffsetToSourceOffset(clip, timelineTime - clip.start);
  return { sourceTime: clip.in + srcOffset, instantSpeed: speed };
}

export function sourceTimeToOutputOffset(clip, sourceTime) {
  return sourceOffsetToOutputOffset(clip, sourceTime - clip.in);
}

export function sliceSpeedCurve(clip, newIn, newOut) {
  if (!clip.speedCurve) return undefined;
  const oldSpan = clip.out - clip.in;
  const curve = normalizeSpeedCurve(clip.speedCurve, oldSpan);
  const relStart = clamp(newIn - clip.in, 0, oldSpan);
  const relEnd = clamp(newOut - clip.in, relStart, oldSpan);
  const newSpan = newOut - newIn;
  if (newSpan <= 0) return undefined;
  const interior = curve.points
    .filter((p) => p.t > relStart + 1e-5 && p.t < relEnd - 1e-5)
    .map((p) => ({ t: p.t + clip.in - newIn, v: p.v }));
  const points = [
    { t: 0, v: evaluateRawCurveSpeed(curve, relStart, oldSpan) },
    ...interior,
    { t: newSpan, v: evaluateRawCurveSpeed(curve, relEnd, oldSpan) },
  ].slice(0, MAX_CURVE_POINTS);
  points[points.length - 1] = { t: newSpan, v: evaluateRawCurveSpeed(curve, relEnd, oldSpan) };
  const segments = [];
  const original = compileClipTiming(clip).segments;
  const append = (end, speed) => {
    const t = Math.min(newSpan, end - newIn);
    if (t <= (segments.at(-1)?.t ?? 0)) return;
    if (segments.at(-1)?.v === speed) segments.at(-1).t = t;
    else segments.push({ t, v: speed });
  };
  if (newIn < clip.in) append(clip.in, original[0].speed);
  for (const s of original) append(clip.in + s.srcOffsetEnd, s.speed);
  append(newOut, original.at(-1).speed);
  return { ease: curve.ease, points, segments };
}
