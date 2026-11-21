// The same static region definitions used by T13. No renderer or server code is imported.
import layouts from '../../../../backend/src/modules/shorts/layouts.json' with { type: 'json' };

const epsilon = 1e-9;
const priorities = ['playhead', 'edge', 'marker', 'scene'];
export const pixelsToSeconds = (pixels, zoom) => pixels / zoom;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function rulerTicks(duration, zoom) {
  const step = 2 ** Math.ceil(Math.log2(64 / zoom));
  return Array.from({ length: Math.floor(duration / step) + 1 }, (_, i) => i * step);
}

function checkReferences(edl) {
  const assets = new Set(edl.assets.map(asset => asset.id));
  if (assets.size !== edl.assets.length) return 'Duplicate asset ID.';
  const ids = new Set();
  for (const track of edl.tracks) {
    for (const item of track.items) {
      if (ids.has(item.id)) return 'Duplicate item ID.';
      ids.add(item.id);
      if (track.type !== 'text' && !assets.has(item.assetId)) return 'Missing source asset.';
    }
  }
  return null;
}

// Input is a canonical EDL. Return either an immutable replacement or an actionable error.
export function editTimeline(edl, { id, type, time, rightId }) {
  const invalid = checkReferences(edl);
  if (invalid) return { error: invalid };
  const track = edl.tracks.find(track => track.items.some(item => item.id === id));
  if (!track) return { error: 'Select a clip first.' };
  const item = track.items.find(item => item.id === id);
  const media = track.type !== 'text';
  const speed = item.speed ?? 1;
  let replacements = [];
  if (type !== 'delete') {
    if (!Number.isFinite(time)) return { error: 'Invalid timeline time.' };
    const end = item.start + item.duration;
    const offset = time - item.start;
    if (type !== 'move' && (item.reverse || item.fadeIn || item.fadeOut ||
        Object.values(item.keyframes ?? {}).some(frames => frames.length) ||
        (item.transition && item.transition.type !== 'none'))) {
      return { error: 'This edit would change effect timing.' };
    }
    const sourceTime = item.in + offset * speed;
    if (type === 'move') replacements = [{ ...item, start: time }];
    else if (type === 'left') replacements = [{ ...item, start: time, duration: end - time,
      ...(media && { in: sourceTime }) }];
    else if (type === 'right') replacements = [{ ...item, duration: offset, ...(media && { out: sourceTime }) }];
    else if (type === 'split') {
      if (typeof rightId !== 'string' || !rightId.trim() ||
          edl.tracks.some(track => track.items.some(clip => clip.id === rightId))) {
        return { error: 'Split requires a unique right-hand item ID.' };
      }
      replacements = [{ ...item, duration: offset, ...(media && { out: sourceTime }) },
        { ...item, id: rightId, start: time, duration: end - time, ...(media && { in: sourceTime }) }];
    } else return { error: 'Unknown timeline operation.' };
    const asset = edl.assets.find(asset => asset.id === item.assetId);
    for (const clip of replacements) {
      if (clip.start < 0 || clip.duration <= 0 || clip.duration + epsilon < 1 / edl.fps ||
          clip.start + clip.duration > edl.duration + epsilon) return { error: 'Outside timeline or shorter than one frame.' };
      if (media && (clip.in < 0 || clip.out > asset.duration || clip.in >= clip.out ||
          Math.abs((clip.out - clip.in) / speed - clip.duration) > 1e-7)) return { error: 'Outside source range.' };
      if (track.items.some(other => other !== item && other.start < clip.start + clip.duration - epsilon &&
          clip.start < other.start + other.duration - epsilon)) return { error: 'Clips on this track cannot overlap.' };
    }
  }
  const items = track.items.flatMap(clip => clip === item ? replacements : [clip]);
  return { edl: { ...edl, tracks: edl.tracks.map(t => t === track ? { ...t, items } : t) } };
}

export function snapTargets(edl, excludedId, playhead, markers = [], sceneCuts = []) {
  const targets = [{ kind: 'playhead', time: playhead, id: '' },
    ...markers.map(({ id, time }) => ({ kind: 'marker', time, id }))];
  for (const track of edl.tracks) {
    for (const item of track.items) {
      if (item.id !== excludedId) {
        for (const time of [item.start, item.start + item.duration]) targets.push({ kind: 'edge', time, id: item.id });
      }
      if (track.type !== 'video' || item.reverse) continue;
      for (const cut of sceneCuts) {
        if (cut.assetId === item.assetId && cut.time >= item.in && cut.time <= item.out) {
          targets.push({ kind: 'scene', id: item.id, time: item.start + (cut.time - item.in) / (item.speed ?? 1) });
        }
      }
    }
  }
  return targets.filter(target => Number.isFinite(target.time) && target.time >= 0 && target.time <= edl.duration);
}

// Moving can align either end. Trimming aligns only the dragged edge.
export function snapTime(time, offsets, targets, zoom, isLegal) {
  const choices = [];
  for (const offset of offsets) {
    for (const target of targets) {
      const value = target.time - offset;
      const distance = Math.abs(value - time) * zoom;
      if (distance <= 8 + epsilon) choices.push({ ...target, distance, value });
    }
  }
  choices.sort((a, b) => a.distance - b.distance || priorities.indexOf(a.kind) - priorities.indexOf(b.kind) ||
    a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) || a.value - b.value);
  return choices.find(choice => isLegal(choice.value))?.value ?? time;
}

export function wantsShortcut(target) {
  return !target?.isContentEditable && !target?.closest?.('input,textarea,select,[contenteditable]:not([contenteditable="false"])');
}

// Conservative display hint for canonical input; ownership and export eligibility are server decisions.
export function needsRenderWarning(edl) {
  const video = edl.tracks.filter(track => track.items.length);
  if (video.length !== 1 || video[0].type !== 'video' || edl.assets.length !== 1) return true;
  const clips = [...video[0].items].sort((a,b) => a.start - b.start);
  const [w,h] = edl.resolution;
  const edge = Math.min(w,h);
  const preset = layouts[edl.layout.preset];
  const exp = edl.export;
  if (clips.length > 32 || ![720,1080].includes(edge) || (w !== h && Math.max(w,h)*9 !== edge*16) ||
      ![24,30].includes(edl.fps) || exp.width !== w || exp.height !== h || exp.fps !== edl.fps ||
      exp.format !== 'mp4' || exp.bitrate !== null || edl.captions !== null || !preset ||
      edl.assets[0].kind !== 'video' || JSON.stringify(edl.layout.regions) !==
      JSON.stringify(preset.map(region => ({ ...region, dstRect: [0,0,w,h] })))) return true;
  return clips.some((item,i) => item.assetId !== edl.assets[0].id ||
    (i > 0 && clips[i-1].start + clips[i-1].duration > item.start + epsilon) ||
    (item.speed ?? 1) !== 1 || Boolean(item.reverse || item.fadeIn || item.fadeOut) ||
    (item.volume ?? 1) !== 1 || (item.transition?.type ?? 'none') !== 'none' ||
    Object.values(item.keyframes ?? {}).some(frames => frames.length) ||
    Boolean(item.transform && (item.transform.x !== 0 || item.transform.y !== 0 || item.transform.rotation !== 0 ||
      item.transform.scale !== 1 || item.transform.opacity !== 1 || String(item.transform.crop) !== '0,0,1,1')));
}
