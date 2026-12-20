export const KEYFRAME_PROPERTIES = ['x', 'y', 'scale', 'rotation', 'opacity'];
export const AUDIO_KEYFRAME_PROPERTIES = ['volume'];
export const ALL_KEYFRAME_PROPERTIES = [...KEYFRAME_PROPERTIES, ...AUDIO_KEYFRAME_PROPERTIES];
export const KEYFRAME_EASES = ['linear', 'easeIn', 'easeOut', 'easeInOut'];
export const MAX_KEYFRAMES_PER_PROPERTY = 32;

export const TRANSFORM_BOUNDS = Object.freeze({
  x: [-2000, 2000],
  y: [-2000, 2000],
  scale: [0.1, 5],
  rotation: [-360, 360],
  opacity: [0, 1],
});

export const VOLUME_BOUNDS = Object.freeze([0, 4]);

export const IDENTITY_TRANSFORM = Object.freeze({
  x: 0,
  y: 0,
  scale: 1,
  rotation: 0,
  opacity: 1,
  crop: [0, 0, 1, 1],
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function applyEase(u, ease = 'linear') {
  const t = clamp(u, 0, 1);
  if (ease === 'easeIn') return t * t;
  if (ease === 'easeOut') return 1 - (1 - t) * (1 - t);
  if (ease === 'easeInOut') return t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
  return t;
}

export function evaluateKeyframeTrack(frames, localTime, fallbackValue) {
  if (!Array.isArray(frames) || frames.length === 0) return fallbackValue;
  if (localTime <= frames[0].t) return frames[0].v;
  if (localTime >= frames.at(-1).t) return frames.at(-1).v;
  for (let i = 0; i < frames.length - 1; i++) {
    const a = frames[i];
    const b = frames[i + 1];
    if (localTime <= b.t) {
      const span = b.t - a.t;
      const u = span > 0 ? (localTime - a.t) / span : 0;
      const [lo, hi] = a.easeRange ?? [0,1];
      const origin = applyEase(lo, a.ease), spanEase = applyEase(hi, a.ease) - origin;
      const eased = spanEase < 1e-12 ? u : (applyEase(lo + u*(hi-lo), a.ease) - origin) / spanEase;
      return a.v + (b.v - a.v) * eased;
    }
  }
  return frames.at(-1).v;
}

export function evaluateClipTransform(clip, localTime) {
  const base = clip.transform ?? IDENTITY_TRANSFORM;
  const keyframes = clip.keyframes ?? {};
  return {
    x: evaluateKeyframeTrack(keyframes.x, localTime, base.x ?? 0),
    y: evaluateKeyframeTrack(keyframes.y, localTime, base.y ?? 0),
    scale: evaluateKeyframeTrack(keyframes.scale, localTime, base.scale ?? 1),
    rotation: evaluateKeyframeTrack(keyframes.rotation, localTime, base.rotation ?? 0),
    opacity: evaluateKeyframeTrack(keyframes.opacity, localTime, base.opacity ?? 1),
  };
}

export function clipHasTransformOrKeyframes(clip) {
  const base = clip.transform;
  if (base && (base.x !== 0 || base.y !== 0 || base.scale !== 1 || base.rotation !== 0 || base.opacity !== 1)) {
    return true;
  }
  const keyframes = clip.keyframes ?? {};
  return KEYFRAME_PROPERTIES.some((prop) => Array.isArray(keyframes[prop]) && keyframes[prop].length > 0);
}

export function sliceClipKeyframes(keyframes, sliceStartOut, sliceEndOut, properties = ALL_KEYFRAME_PROPERTIES) {
  if (!keyframes || typeof keyframes !== 'object') return undefined;
  const newDuration = sliceEndOut - sliceStartOut;
  if (!Number.isFinite(newDuration) || newDuration <= 0) return undefined;
  const next = {};
  let hasAny = false;

  for (const prop of properties) {
    const frames = keyframes[prop];
    if (!Array.isArray(frames) || frames.length === 0) continue;
    hasAny = true;
    const inside = frames
      .filter((kf) => kf.t > sliceStartOut + 1e-6 && kf.t < sliceEndOut - 1e-6)
      .map((kf) => ({ ...kf, t: kf.t - sliceStartOut }));

    if (sliceStartOut >= frames.at(-1).t || sliceEndOut <= frames[0].t) {
      next[prop] = [{ t: 0, v: evaluateKeyframeTrack(frames, sliceStartOut, frames[0].v) }];
      continue;
    }
    const result = [];
    const crossesStart = frames[0].t <= sliceStartOut + 1e-6 && frames.at(-1).t > sliceStartOut - 1e-6;
    if (crossesStart || (inside.length > 0 && frames[0].t < sliceStartOut - 1e-6)) {
      const startFrame = frames.find((kf) => Math.abs(kf.t - sliceStartOut) <= 1e-6);
      const startEase = startFrame?.ease
        ?? [...frames].reverse().find((kf) => kf.t < sliceStartOut)?.ease
        ?? 'linear';
      result.push({
        t: 0,
        v: evaluateKeyframeTrack(frames, sliceStartOut, frames[0].v),
        ease: startEase,
      });
    }
    for (const kf of inside) {
      if (result.length === 0 || kf.t > result.at(-1).t + 1e-6) {
        result.push(kf);
      }
    }
    const crossesEnd = frames.at(-1).t >= sliceEndOut - 1e-6 && frames[0].t < sliceEndOut + 1e-6;
    if (crossesEnd || (inside.length > 0 && frames.at(-1).t > sliceEndOut + 1e-6)) {
      if (result.length === 0 || newDuration > result.at(-1).t + 1e-6) {
        const endFrame = frames.find((kf) => Math.abs(kf.t - sliceEndOut) <= 1e-6);
        result.push({
          t: newDuration,
          v: evaluateKeyframeTrack(frames, sliceEndOut, frames.at(-1).v),
          ease: endFrame?.ease ?? 'linear',
        });
      }
    }
    for (let i = 0; i + 1 < result.length; i++) {
      const start = result[i].t + sliceStartOut, end = result[i+1].t + sliceStartOut;
      const index = frames.findIndex((frame, j) => frames[j+1] && frame.t <= (start+end)/2 && frames[j+1].t >= (start+end)/2);
      if (index < 0 || !frames[index].ease || frames[index].ease === 'linear') continue;
      const a = frames[index], b = frames[index+1];
      const [lo,hi] = a.easeRange ?? [0,1];
      const phase = t => clamp(lo + (hi-lo)*(t-a.t)/(b.t-a.t), 0, 1);
      result[i].easeRange = [phase(start),phase(end)];
    }
    if (result.length > 0) next[prop] = result.slice(0, MAX_KEYFRAMES_PER_PROPERTY);
  }
  return hasAny && Object.keys(next).length > 0 ? next : undefined;
}

export function scaleKeyframesToDuration(keyframes, oldDuration, newDuration) {
  if (!keyframes || typeof keyframes !== 'object') return keyframes;
  if (!Number.isFinite(oldDuration) || oldDuration <= 0 || !Number.isFinite(newDuration) || newDuration <= 0) {
    return keyframes;
  }
  const ratio = newDuration / oldDuration;
  const next = {};
  for (const [prop, frames] of Object.entries(keyframes)) {
    if (!Array.isArray(frames) || frames.length === 0) {
      next[prop] = frames;
      continue;
    }
    const scaled = [];
    for (const kf of frames) {
      const t = clamp(kf.t * ratio, 0, newDuration);
      if (scaled.length === 0 || t > scaled.at(-1).t + 1e-6) {
        scaled.push({ ...kf, t });
      }
    }
    next[prop] = scaled;
  }
  return next;
}
