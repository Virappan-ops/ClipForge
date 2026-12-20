// The same static region definitions used by T13. No renderer or server code is imported.
import layouts from '../../../../backend/src/modules/shorts/layouts.json' with { type: 'json' };
import {
  compileClipTiming,
  MAX_CLIP_SPEED,
  MIN_CLIP_SPEED,
  outputOffsetToSourceOffset,
  prepareSpeedCurve,
  sliceSpeedCurve,
  sourceTimeToOutputOffset,
} from '../../../../shared/edl/timing.mjs';
import {
  ALL_KEYFRAME_PROPERTIES,
  IDENTITY_TRANSFORM,
  KEYFRAME_EASES,
  KEYFRAME_PROPERTIES,
  MAX_KEYFRAMES_PER_PROPERTY,
  TRANSFORM_BOUNDS,
  VOLUME_BOUNDS,
  scaleKeyframesToDuration,
  sliceClipKeyframes,
} from '../../../../shared/edl/keyframes.mjs';
import {
  MAX_AUDIO_ASSETS,
  MAX_AUDIO_CLIPS_PER_TRACK,
  MAX_AUDIO_TRACKS,
  MAX_CLIP_VOLUME,
  MAX_TOTAL_AUDIO_CLIPS,
  MAX_TRACK_VOLUME,
  MIN_CLIP_VOLUME,
} from '../../../../shared/edl/audio.mjs';
import {
  COLOR_PARAM_BOUNDS,
  COLOR_PRESET_MAP,
  DEFAULT_COLOR_GRADE,
  clipHasColorGrading,
  normalizeClipColor,
} from '../../../../shared/edl/color.mjs';
import {
  MIN_TRANSITION_DURATION,
  TRANSITION_PRESET_IDS,
  TRANSITION_TOLERANCE_SEC,
  isBoundaryCutTransition,
  maxSafeBoundaryDuration,
  normalizeTransition,
  quantizeTransitionDuration,
  resolveVideoTrackTransitions,
  transitionIsActive,
} from '../../../../shared/edl/transitions.mjs';
import {
  DEFAULT_EFFECT_DURATION,
  EFFECT_KEYFRAME_PARAMS,
  EFFECT_PARAM_BOUNDS,
  EFFECT_PRESET_IDS,
  MAX_EFFECT_DURATION,
  MAX_EFFECT_TRACKS,
  MAX_TOTAL_EFFECTS,
  MIN_EFFECT_DURATION,
  createEffectItem,
  sanitizeEffectParams,
  validateEffectStackBounds,
} from '../../../../shared/edl/effects.mjs';

const epsilon = 1e-9;
const priorities = ['playhead', 'edge', 'marker', 'scene'];
export const pixelsToSeconds = (pixels, zoom) => pixels / zoom;
export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function rulerTicks(duration, zoom, start = 0, end = duration) {
  const step = 2 ** Math.ceil(Math.log2(64 / zoom));
  const first = Math.max(0, Math.floor(start / step));
  const last = Math.floor(Math.min(duration, end) / step);
  return Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => (first + i) * step);
}

// A free drop preserves every other clip. Inside an occupied clip, rotate only
// the affected block and retain the gaps between its original timeline slots.
export function dragClip(edl, id, time, pointerTime, targetTrackId) {
  const track = edl.tracks.find(t => t.items.some(item => item.id === id));
  if (!track) return editTimeline(edl, { id, type: 'move', time });
  if (track.type === 'text') return editTimeline(edl, { id, type: 'move', time });

  if ((track.type === 'audio' || track.type === 'effect') && targetTrackId && targetTrackId !== track.id) {
    const dest = edl.tracks.find(t => t.id === targetTrackId && t.type === track.type);
    if (dest) {
      const moving = track.items.find(i => i.id === id);
      const nextStart = Math.max(0, time);
      if (dest.items.every(other => other.start >= nextStart + moving.duration - epsilon ||
          other.start + other.duration <= nextStart + epsilon)) {
        const nextEdl = {
          ...edl,
          duration: track.type === 'effect' ? edl.duration : Math.max(edl.duration, nextStart + moving.duration),
        };
        if (track.type === 'effect') {
          if (nextStart + moving.duration > edl.duration + epsilon) {
            return { error: 'Effect cannot extend beyond timeline duration.' };
          }
          return editTimeline(nextEdl, { id, type: 'effect', time: nextStart, targetTrackId, skipLink: true });
        }
        return editTimeline(nextEdl, { id, type: 'audio', time: nextStart, targetTrackId, skipLink: true });
      }
      return { error: 'Clips on this track cannot overlap.' };
    }
  }

  const ordered = [...track.items].sort((a, b) => a.start - b.start);
  const from = ordered.findIndex(item => item.id === id);
  const moving = ordered[from];
  time = Math.max(0, time);
  if (ordered.every(item => item === moving || item.start >= time + moving.duration - epsilon ||
      item.start + item.duration <= time + epsilon)) {
    return editTimeline({ ...edl, duration: track.type === 'effect' ? edl.duration : Math.max(edl.duration, time + moving.duration) }, { id, type: 'move', time });
  }
  if (track.type === 'effect') {
    return { error: 'Effects on the same track cannot overlap. Drag to another effect lane to stack.' };
  }
  const hit = ordered.findIndex(item => item !== moving && pointerTime >= item.start &&
    pointerTime <= item.start + item.duration);
  if (hit < 0) return { error: 'Move into open space or drop on another clip to reorder.' };
  const after = pointerTime >= ordered[hit].start + ordered[hit].duration / 2;
  const to = hit + Number(after) - Number(from < hit);
  if (to === from) return {};
  const low = Math.min(to, from), high = Math.max(to, from);
  const sequence = ordered.slice();
  sequence.splice(from, 1);
  sequence.splice(to, 0, moving);
  let start = ordered[low].start;
  for (let i = low; i <= high; i++) {
    const clean = isBoundaryCutTransition(sequence[i].transition)
      ? { ...sequence[i], start, transition: { type: 'none', duration: 0 } }
      : { ...sequence[i], start };
    sequence[i] = clean;
    if (i < high) {
      const gap = Math.max(0, ordered[i + 1].start - (ordered[i].start + ordered[i].duration));
      start += sequence[i].duration + gap;
    }
  }
  const reconciled = reconcileVideoItemsTransitions(sequence, edl.fps);
  const tracks = edl.tracks.map(t => t === track ? { ...t, items: reconciled } : t);
  const nextMax = Math.max(0, ...tracks.flatMap(t => t.items.map(c => c.start + c.duration)));
  return { edl: { ...edl, tracks, duration: nextMax },
    insertion: reconciled[to].start };
}

function checkReferences(edl) {
  const assets = new Set(edl.assets.map(asset => asset.id));
  if (assets.size !== edl.assets.length) return 'Duplicate asset ID.';
  const ids = new Set();
  for (const track of edl.tracks) {
    for (const item of track.items) {
      if (ids.has(item.id)) return 'Duplicate item ID.';
      ids.add(item.id);
      if (track.type !== 'text' && track.type !== 'effect' && !assets.has(item.assetId)) return 'Missing source asset.';
    }
  }
  return null;
}

function withClipSlices(item, { id, start, duration, inTime, outTime, sliceStartOut, sliceEndOut, media }) {
  const rest = { ...item };
  delete rest.keyframes;
  delete rest.speedCurve;
  const nextCurve = media && item.speedCurve ? sliceSpeedCurve(item, inTime, outTime) : undefined;
  const kfProps = !media && item.params ? EFFECT_KEYFRAME_PARAMS : ALL_KEYFRAME_PROPERTIES;
  const nextKf = sliceClipKeyframes(item.keyframes, sliceStartOut, sliceEndOut, kfProps);
  const clampedIn = item.fadeIn !== undefined ? Math.min(item.fadeIn, duration) : undefined;
  const clampedOut = item.fadeOut !== undefined
    ? Math.min(item.fadeOut, Math.max(0, duration - (clampedIn ?? 0)))
    : undefined;
  const nextPhase = !media && item.params !== undefined
    ? Math.max(0, (item.phaseOffset ?? 0) + sliceStartOut)
    : undefined;
  return {
    ...rest,
    ...(id ? { id } : {}),
    start,
    duration,
    ...(nextPhase !== undefined ? { phaseOffset: nextPhase } : {}),
    ...(media && {
      in: inTime,
      out: outTime,
      ...(clampedIn !== undefined && { fadeIn: clampedIn }),
      ...(clampedOut !== undefined && { fadeOut: clampedOut }),
    }),
    ...(nextCurve ? { speedCurve: nextCurve } : {}),
    ...(nextKf ? { keyframes: nextKf } : {}),
  };
}

function resolveSourceOffset(item, offset) {
  if (!item.speedCurve) return offset * (item.speed ?? 1);
  if (offset < 0) {
    const startSpeed = compileClipTiming(item).segments[0].speed;
    return offset * startSpeed;
  }
  if (offset > item.duration) {
    const endSpeed = compileClipTiming(item).segments.at(-1).speed;
    return (item.out - item.in) + (offset - item.duration) * endSpeed;
  }
  return outputOffsetToSourceOffset(item, offset).srcOffset;
}

function reflowTrackItems(items, originalItem, updatedItem) {
  const mapped = items.map(clip => clip === originalItem ? updatedItem : clip).sort((a, b) => a.start - b.start);
  const idx = mapped.indexOf(updatedItem);
  for (let i = idx + 1; i < mapped.length; i++) {
    const prevEnd = mapped[i - 1].start + mapped[i - 1].duration;
    if (prevEnd > mapped[i].start + epsilon) {
      mapped[i] = { ...mapped[i], start: prevEnd };
    }
  }
  return mapped;
}

function nextAudioTrackId(tracks) {
  const existing = new Set(tracks.map(t => t.id));
  for (let i = 1; i <= MAX_AUDIO_TRACKS + 4; i++) {
    const id = 'a' + i;
    if (!existing.has(id)) return { id, index: i };
  }
  return { id: 'a_' + Date.now(), index: tracks.length + 1 };
}

function findFreeAudioTrack(edl, start, duration, preferredTrackId) {
  const fits = (track) => track.type === 'audio' && track.items.every(other =>
    other.start >= start + duration - epsilon || other.start + other.duration <= start + epsilon);
  if (preferredTrackId) {
    const pref = edl.tracks.find(t => t.id === preferredTrackId);
    if (pref && fits(pref)) return { edl, track: pref };
  }
  const reusable = edl.tracks.find(fits);
  if (reusable) return { edl, track: reusable };
  const audioCount = edl.tracks.filter(t => t.type === 'audio').length;
  if (audioCount >= MAX_AUDIO_TRACKS) return { error: `Maximum ${MAX_AUDIO_TRACKS} audio tracks supported.` };
  const added = addAudioTrack(edl);
  if (added.error) return added;
  return { edl: added.edl, track: added.track };
}

export function addAudioTrack(edl) {
  const audioTracks = edl.tracks.filter(t => t.type === 'audio');
  if (audioTracks.length >= MAX_AUDIO_TRACKS) {
    return { error: `Maximum ${MAX_AUDIO_TRACKS} audio tracks reached.` };
  }
  const { id, index } = nextAudioTrackId(edl.tracks);
  const track = { id, type: 'audio', name: `Audio ${index}`, volume: 1, muted: false, solo: false, items: [] };
  const textIdx = edl.tracks.findIndex(t => t.type === 'text');
  const tracks = textIdx >= 0
    ? [...edl.tracks.slice(0, textIdx), track, ...edl.tracks.slice(textIdx)]
    : [...edl.tracks, track];
  return { edl: { ...edl, tracks }, track };
}

export function updateTrackAudio(edl, { trackId, muted, solo, volume }) {
  const track = edl.tracks.find(t => t.id === trackId && (t.type === 'video' || t.type === 'audio'));
  if (!track) return { error: 'Audio-capable track not found.' };
  const next = { ...track };
  if (muted !== undefined) next.muted = Boolean(muted);
  if (solo !== undefined) next.solo = Boolean(solo);
  if (volume !== undefined) {
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > MAX_TRACK_VOLUME) {
      return { error: `Track volume must be between 0 and ${MAX_TRACK_VOLUME}.` };
    }
    next.volume = volume;
  }
  return { edl: { ...edl, tracks: edl.tracks.map(t => t === track ? next : t) } };
}

export function removeAudioTrack(edl, trackId) {
  const track = edl.tracks.find(t => t.id === trackId && t.type === 'audio');
  if (!track) return { error: 'Audio track not found.' };
  if (track.items.length > 0) return { error: 'Remove clips on this audio track before deleting it.' };
  if (edl.tracks.filter(t => t.type === 'audio').length <= 1) return { error: 'Keep at least one audio lane.' };
  return { edl: { ...edl, tracks: edl.tracks.filter(t => t !== track) } };
}

export function extractAudioFromClip(edl, clipId, newAudioId) {
  const track = edl.tracks.find(t => t.type === 'video' && t.items.some(i => i.id === clipId));
  if (!track) return { error: 'Select a video clip first.' };
  const vclip = track.items.find(i => i.id === clipId);
  if (vclip.audioDetached) return { error: 'Audio has already been extracted from this clip.' };
  if (typeof newAudioId !== 'string' || !newAudioId.trim() ||
      edl.tracks.some(t => t.items.some(c => c.id === newAudioId))) {
    return { error: 'Extraction requires a unique clip ID.' };
  }
  const dest = findFreeAudioTrack(edl, vclip.start, vclip.duration);
  if (dest.error) return dest;
  const { edl: withTrack, track: audioTrack } = dest;

  const updatedVideo = {
    ...vclip,
    audioDetached: true,
    fadeIn: 0,
    fadeOut: 0,
    volume: 1,
  };
  if (updatedVideo.keyframes?.volume) {
    const restKf = { ...updatedVideo.keyframes };
    delete restKf.volume;
    if (Object.keys(restKf).length > 0) updatedVideo.keyframes = restKf;
    else delete updatedVideo.keyframes;
  }

  const extractedClip = {
    id: newAudioId,
    assetId: vclip.assetId,
    start: vclip.start,
    duration: vclip.duration,
    in: vclip.in,
    out: vclip.out,
    speed: vclip.speed ?? 1,
    ...(vclip.speedCurve ? { speedCurve: structuredClone(vclip.speedCurve) } : {}),
    volume: vclip.volume ?? 1,
    muted: vclip.muted ?? false,
    fadeIn: vclip.fadeIn ?? 0,
    fadeOut: vclip.fadeOut ?? 0,
    ...(vclip.keyframes?.volume?.length ? { keyframes: { volume: structuredClone(vclip.keyframes.volume) } } : {}),
    detachedFromId: vclip.id,
  };

  const tracks = withTrack.tracks.map(t => {
    if (t.id === track.id) return { ...t, items: t.items.map(c => c.id === vclip.id ? updatedVideo : c) };
    if (t.id === audioTrack.id) return { ...t, items: [...t.items, extractedClip].sort((a, b) => a.start - b.start) };
    return t;
  });
  return { edl: { ...withTrack, tracks }, extractedClip };
}

export function toggleClipLink(edl, clipId, linkGroupId = 'link_' + clipId) {
  let clipTrack, target;
  for (const t of edl.tracks) {
    const found = t.items.find(i => i.id === clipId);
    if (found) { clipTrack = t; target = found; break; }
  }
  if (!target) return { error: 'Clip not found.' };
  if (target.linkGroupId) {
    const gid = target.linkGroupId;
    const tracks = edl.tracks.map(t => ({
      ...t,
      items: t.items.map(c => {
        if (c.linkGroupId !== gid) return c;
        const clean = { ...c };
        delete clean.linkGroupId;
        return clean;
      }),
    }));
    return { edl: { ...edl, tracks }, linked: false };
  }
  let partner = null;
  if (clipTrack.type === 'audio' && target.detachedFromId) {
    partner = edl.tracks.flatMap(t => t.items).find(c => c.id === target.detachedFromId);
  } else if (clipTrack.type === 'video') {
    partner = edl.tracks.flatMap(t => t.items).find(c => c.detachedFromId === target.id);
  }
  if (!partner) return { error: 'No matching audio/video pair found to link.' };
  const tracks = edl.tracks.map(t => ({
    ...t,
    items: t.items.map(c => (c.id === target.id || c.id === partner.id) ? { ...c, linkGroupId } : c),
  }));
  return { edl: { ...edl, tracks }, linked: true };
}

export function addAudioAssetClip(edl, assetDoc, { start = 0, trackId, clipId } = {}) {
  if (!assetDoc || !['audio', 'sfx'].includes(assetDoc.kind) || !Number.isFinite(assetDoc.meta?.duration) || assetDoc.meta.duration <= 0) {
    return { error: 'Invalid audio asset.' };
  }
  const refPath = 'audio:' + String(assetDoc._id);
  let assetEntry = edl.assets.find(a => a.path === refPath);
  let nextAssets = edl.assets;
  if (!assetEntry) {
    const audioAssetCount = edl.assets.filter(a => a.kind === 'audio' || a.kind === 'sfx').length;
    if (audioAssetCount >= MAX_AUDIO_ASSETS) {
      return { error: `Maximum ${MAX_AUDIO_ASSETS} imported audio assets per timeline.` };
    }
    const baseKey = 'aud_' + String(assetDoc._id).slice(-8);
    let key = baseKey;
    let n = 1;
    while (edl.assets.some(a => a.id === key)) key = `${baseKey}_${++n}`;
    assetEntry = {
      id: key,
      kind: assetDoc.kind,
      path: refPath,
      duration: assetDoc.meta.duration,
      ...(assetDoc.title ? { name: String(assetDoc.title).slice(0, 200) } : {}),
    };
    nextAssets = [...edl.assets, assetEntry];
  }
  const totalAudioClips = edl.tracks.filter(t => t.type === 'audio').reduce((n, t) => n + t.items.length, 0);
  if (totalAudioClips >= MAX_TOTAL_AUDIO_CLIPS) {
    return { error: `Maximum ${MAX_TOTAL_AUDIO_CLIPS} audio clips per timeline.` };
  }
  const clipStart = Math.max(0, Number.isFinite(start) ? start : 0);
  const clipDuration = assetDoc.meta.duration;
  const dest = findFreeAudioTrack({ ...edl, assets: nextAssets }, clipStart, clipDuration, trackId);
  if (dest.error) return dest;
  const id = clipId || ('ac_' + String(assetDoc._id).slice(-6) + '_' + (totalAudioClips + 1));
  const clip = {
    id,
    assetId: assetEntry.id,
    start: clipStart,
    duration: clipDuration,
    in: 0,
    out: clipDuration,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
  };
  const tracks = dest.edl.tracks.map(t => t.id === dest.track.id
    ? { ...t, items: [...t.items, clip].sort((a, b) => a.start - b.start) }
    : t);
  const maxEnd = Math.max(0, ...tracks.flatMap(t => t.items.map(c => c.start + c.duration)));
  return { edl: { ...dest.edl, assets: nextAssets, duration: maxEnd, tracks }, clip };
}

export const MAX_VIDEO_ASSETS = 12;

export function addVideoAssetClip(edl, videoDoc, { start, clipId } = {}) {
  if (!videoDoc || !videoDoc._id || !Number.isFinite(videoDoc.meta?.duration) || videoDoc.meta.duration <= 0) {
    return { error: 'Video asset is missing valid duration metadata.' };
  }
  if (videoDoc.status && videoDoc.status !== 'ready') {
    return { error: 'Video must finish processing before adding to the timeline.' };
  }
  const refPath = 'video:' + String(videoDoc._id);
  let assetEntry = edl.assets.find(a => a.path === refPath);
  let nextAssets = edl.assets;
  if (!assetEntry) {
    const videoAssetCount = edl.assets.filter(a => a.kind === 'video').length;
    if (videoAssetCount >= MAX_VIDEO_ASSETS) {
      return { error: `Maximum ${MAX_VIDEO_ASSETS} video sources per timeline.` };
    }
    const baseKey = 'vid_' + String(videoDoc._id).slice(-8);
    let key = baseKey;
    let n = 1;
    while (edl.assets.some(a => a.id === key)) key = `${baseKey}_${++n}`;
    assetEntry = {
      id: key,
      kind: 'video',
      path: refPath,
      duration: videoDoc.meta.duration,
      ...(videoDoc.title ? { name: String(videoDoc.title).slice(0, 200) } : {}),
    };
    nextAssets = [...edl.assets, assetEntry];
  }
  const videoTrack = edl.tracks.find(t => t.type === 'video');
  if (!videoTrack) return { error: 'No video track available.' };
  if (videoTrack.items.length >= 32) {
    return { error: 'Maximum 32 video clips per timeline.' };
  }
  const clipDuration = videoDoc.meta.duration;
  const sorted = [...videoTrack.items].sort((a, b) => a.start - b.start);
  const videoEnd = sorted.reduce((m, c) => Math.max(m, c.start + c.duration), 0);
  const requested = Number.isFinite(start) ? Math.max(0, start) : videoEnd;
  const fitsAtRequested = sorted.every(other =>
    other.start >= requested + clipDuration - epsilon || other.start + other.duration <= requested + epsilon);
  const clipStart = fitsAtRequested ? requested : videoEnd;
  const id = clipId || ('vc_' + String(videoDoc._id).slice(-6) + '_' + (sorted.length + 1));
  const finalId = edl.tracks.some(t => t.items.some(c => c.id === id))
    ? id + '_' + Date.now().toString(36).slice(-4)
    : id;
  const clip = {
    id: finalId,
    assetId: assetEntry.id,
    start: clipStart,
    duration: clipDuration,
    in: 0,
    out: clipDuration,
    speed: 1,
    volume: 1,
    muted: false,
    fadeIn: 0,
    fadeOut: 0,
  };
  const nextItems = [...videoTrack.items, clip].sort((a, b) => a.start - b.start);
  const tracks = edl.tracks.map(t => t === videoTrack ? { ...t, items: nextItems } : t);
  const maxEnd = Math.max(0, ...tracks.flatMap(t => t.items.map(c => c.start + c.duration)));
  return { edl: { ...edl, assets: nextAssets, duration: maxEnd, tracks }, clip };
}

export function removeUnusedVideoAsset(edl, assetId) {
  const idx = edl.assets.findIndex(a => a.id === assetId && a.kind === 'video');
  if (idx < 0) return { error: 'Video source not found in project.' };
  const primaryVideo = edl.assets.find(a => a.kind === 'video');
  if (primaryVideo && primaryVideo.id === assetId) {
    return { error: 'Cannot remove the primary project video.' };
  }
  if (edl.tracks.some(t => t.items.some(item => item.assetId === assetId))) {
    return { error: 'Remove timeline clips using this video before unlinking it.' };
  }
  return { edl: { ...edl, assets: edl.assets.filter(a => a.id !== assetId) } };
}

function nextEffectTrackId(tracks) {
  const existing = new Set(tracks.map(t => t.id));
  for (let i = 1; i <= MAX_EFFECT_TRACKS + 4; i++) {
    const id = 'fx' + i;
    if (!existing.has(id)) return { id, index: i };
  }
  return { id: 'fx_' + Date.now(), index: tracks.length + 1 };
}

export function addEffectTrack(edl) {
  const effectTracks = edl.tracks.filter(t => t.type === 'effect');
  if (effectTracks.length >= MAX_EFFECT_TRACKS) {
    return { error: `Maximum ${MAX_EFFECT_TRACKS} effect tracks supported.` };
  }
  const { id, index } = nextEffectTrackId(edl.tracks);
  const track = { id, type: 'effect', name: `Effects ${index}`, items: [] };
  const textIdx = edl.tracks.findIndex(t => t.type === 'text');
  const tracks = textIdx >= 0
    ? [...edl.tracks.slice(0, textIdx), track, ...edl.tracks.slice(textIdx)]
    : [...edl.tracks, track];
  return { edl: { ...edl, tracks }, track };
}

export function removeEffectTrack(edl, trackId) {
  const track = edl.tracks.find(t => t.id === trackId && t.type === 'effect');
  if (!track) return { error: 'Effect track not found.' };
  if (track.items.length > 0) return { error: 'Remove effects on this track before deleting it.' };
  return { edl: { ...edl, tracks: edl.tracks.filter(t => t !== track) } };
}

export function addEffectItem(edl, presetType, { start = 0, duration, trackId, id } = {}) {
  if (!EFFECT_PRESET_IDS.includes(presetType)) {
    return { error: 'Unsupported effect preset.' };
  }
  const timelineDur = edl.duration ?? 0;
  if (timelineDur < MIN_EFFECT_DURATION) {
    return { error: 'Add a video clip to the timeline before adding effects.' };
  }
  const totalCount = edl.tracks.filter(t => t.type === 'effect').reduce((n, t) => n + t.items.length, 0);
  if (totalCount >= MAX_TOTAL_EFFECTS) {
    return { error: `Maximum ${MAX_TOTAL_EFFECTS} total effects per timeline.` };
  }
  const maxStart = Math.max(0, timelineDur - MIN_EFFECT_DURATION);
  const safeStart = clamp(Number.isFinite(start) ? start : 0, 0, maxStart);
  const maxAvail = Math.max(MIN_EFFECT_DURATION, timelineDur - safeStart);
  const targetDur = clamp(
    Number.isFinite(duration) ? duration : Math.min(DEFAULT_EFFECT_DURATION, maxAvail),
    MIN_EFFECT_DURATION,
    Math.min(MAX_EFFECT_DURATION, maxAvail),
  );
  const item = createEffectItem(presetType, { id, start: safeStart, duration: targetDur });
  if (!item) return { error: 'Could not create effect item.' };
  if (edl.tracks.some(t => t.items.some(c => c.id === item.id))) {
    item.id = `${item.id}_${Date.now().toString(36).slice(-4)}`;
  }

  const fits = (track) => track.type === 'effect' && track.items.every(other =>
    other.start >= item.start + item.duration - epsilon || other.start + other.duration <= item.start + epsilon);
  let baseEdl = edl;
  let targetTrack = trackId ? edl.tracks.find(t => t.id === trackId && fits(t)) : null;
  if (!targetTrack) targetTrack = edl.tracks.find(fits);
  if (!targetTrack) {
    const added = addEffectTrack(edl);
    if (added.error) return added;
    baseEdl = added.edl;
    targetTrack = added.track;
  }
  const nextTracks = baseEdl.tracks.map(t => t.id === targetTrack.id
    ? { ...t, items: [...t.items, item].sort((a, b) => a.start - b.start) }
    : t);
  const candidate = { ...baseEdl, tracks: nextTracks };
  const stackErr = validateEffectStackBounds(candidate);
  if (stackErr) return { error: stackErr };
  return { edl: candidate, item, track: targetTrack };
}

export function duplicateEffectItem(edl, itemId, newId) {
  const track = edl.tracks.find(t => t.type === 'effect' && t.items.some(i => i.id === itemId));
  if (!track) return { error: 'Effect item not found.' };
  const source = track.items.find(i => i.id === itemId);
  const dup = structuredClone(source);
  dup.id = newId || `${source.id}_copy_${Date.now().toString(36).slice(-4)}`;
  if (edl.tracks.some(t => t.items.some(i => i.id === dup.id))) {
    return { error: 'Duplicate requires a unique effect ID.' };
  }
  // Try placing on another effect track at same start, or right after source on same track
  const otherFree = edl.tracks.find(t => t.type === 'effect' && t !== track && t.items.every(o =>
    o.start >= dup.start + dup.duration - epsilon || o.start + o.duration <= dup.start + epsilon));
  let baseEdl = edl;
  let destTrack = otherFree;
  if (!destTrack) {
    const afterStart = source.start + source.duration;
    if (afterStart + dup.duration <= edl.duration + epsilon && track.items.every(o =>
      o.start >= afterStart + dup.duration - epsilon || o.start + o.duration <= afterStart + epsilon)) {
      dup.start = afterStart;
      destTrack = track;
    } else if (edl.tracks.filter(t => t.type === 'effect').length < MAX_EFFECT_TRACKS) {
      const added = addEffectTrack(edl);
      if (!added.error) { baseEdl = added.edl; destTrack = added.track; }
    }
  }
  if (!destTrack) return { error: 'No free effect lane or timeline room to duplicate.' };
  const nextTracks = baseEdl.tracks.map(t => t.id === destTrack.id
    ? { ...t, items: [...t.items, dup].sort((a, b) => a.start - b.start) }
    : t);
  const candidate = { ...baseEdl, tracks: nextTracks };
  const stackErr = validateEffectStackBounds(candidate);
  if (stackErr) return { error: stackErr };
  return { edl: candidate, item: dup };
}

function sanitizeClipColor(input) {
  if (input === null) return null;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Invalid clip color payload.' };
  }
  if (input.preset !== undefined && (typeof input.preset !== 'string' || !COLOR_PRESET_MAP.has(input.preset))) {
    return { error: 'Unsupported color preset.' };
  }
  for (const [param, [min, max]] of Object.entries(COLOR_PARAM_BOUNDS)) {
    if (input[param] !== undefined && (typeof input[param] !== 'number' || !Number.isFinite(input[param]) ||
        input[param] < min || input[param] > max)) {
      return { error: `Color ${param} must be between ${min} and ${max}.` };
    }
  }
  const normalized = normalizeClipColor(input);
  if (normalized.preset === 'none' && !clipHasColorGrading(normalized) &&
      normalized.intensity === DEFAULT_COLOR_GRADE.intensity) {
    return null;
  }
  return normalized;
}

export function applyColorToAllVideoClips(edl, colorInput) {
  const clean = sanitizeClipColor(colorInput);
  if (clean?.error) return clean;
  let updatedCount = 0;
  const tracks = edl.tracks.map(t => {
    if (t.type !== 'video') return t;
    return {
      ...t,
      items: t.items.map(clip => {
        updatedCount += 1;
        const next = { ...clip };
        if (clean) next.color = { ...clean };
        else delete next.color;
        return next;
      }),
    };
  });
  if (updatedCount === 0) return { error: 'No video clips found to apply color grade.' };
  return { edl: { ...edl, tracks }, updatedCount };
}

function reconcileVideoItemsTransitions(items, fps = 30) {
  if (!items.some(c => transitionIsActive(c.transition) || transitionIsActive(c.exitTransition))) {
    return items;
  }
  const sorted = [...items].sort((a, b) => a.start - b.start);
  const frameSec = 1 / (Number.isFinite(fps) && fps > 0 ? fps : 30);
  let prevPrevEnd = 0;
  let prevEnd = 0;
  const changes = new Map();
  for (let i = 0; i < sorted.length; i++) {
    const item = sorted[i];
    let cur = item;
    const ensureMutable = () => {
      if (cur === item) cur = { ...item };
      return cur;
    };
    const prev = i > 0 ? sorted[i - 1] : null;
    if (isBoundaryCutTransition(cur.transition)) {
      const overlap = prev ? (prevEnd - cur.start) : -1;
      const validOverlap = Boolean(prev && Math.abs(overlap - cur.transition.duration) <= TRANSITION_TOLERANCE_SEC &&
        cur.start >= prevPrevEnd - 1e-6 && cur.duration >= overlap + frameSec - 1e-6 &&
        prev.duration >= overlap + frameSec - 1e-6);
      if (!validOverlap) {
        const nextCur = ensureMutable();
        if (prev && nextCur.start < prevEnd - epsilon) {
          nextCur.start = prevEnd;
        }
        nextCur.transition = { type: 'none', duration: 0 };
      }
    } else if (transitionIsActive(cur.transition)) {
      if (cur.transition.type !== 'fade' || cur.transition.mode !== 'in' || cur.duration < MIN_TRANSITION_DURATION + frameSec) {
        ensureMutable().transition = { type: 'none', duration: 0 };
      } else if (cur.transition.duration > cur.duration - frameSec) {
        ensureMutable().transition = { ...cur.transition, duration: quantizeTransitionDuration(cur.duration - frameSec, fps) };
      }
    }
    if (transitionIsActive(cur.exitTransition)) {
      const next = i + 1 < sorted.length ? sorted[i + 1] : null;
      const nextOverlap = next && isBoundaryCutTransition(next.transition) ? next.transition.duration : 0;
      const inOverlap = transitionIsActive(cur.transition) ? cur.transition.duration : 0;
      const avail = cur.duration - inOverlap - frameSec;
      if (nextOverlap > 1e-6 || avail < MIN_TRANSITION_DURATION - 1e-6) {
        delete ensureMutable().exitTransition;
      } else if (cur.exitTransition.duration > avail) {
        ensureMutable().exitTransition = { ...cur.exitTransition, duration: quantizeTransitionDuration(avail, fps) };
      }
    }
    if (cur !== item) changes.set(item.id, cur);
    prevPrevEnd = prevEnd;
    prevEnd = Math.max(prevEnd, cur.start + cur.duration);
  }
  return changes.size === 0 ? items : items.map(item => changes.get(item.id) ?? item);
}

function trackItemsOverlapLegally(edl, track, sortedItems) {
  if (track.type === 'text' || track.type === 'effect') {
    for (let i = 1; i < sortedItems.length; i++) {
      if (sortedItems[i].start < sortedItems[i - 1].start + sortedItems[i - 1].duration - epsilon) return false;
    }
    return true;
  }
  if (track.type === 'video') {
    let prevPrevEnd = 0;
    let prevEnd = 0;
    for (let i = 0; i < sortedItems.length; i++) {
      const c = sortedItems[i];
      if (c.start < prevEnd - epsilon) {
        const isCut = isBoundaryCutTransition(c.transition);
        if (!isCut || i === 0) return false;
        const overlap = prevEnd - c.start;
        if (Math.abs(overlap - c.transition.duration) > TRANSITION_TOLERANCE_SEC) return false;
        if (c.start < prevPrevEnd - 1e-6) return false;
      }
      prevPrevEnd = prevEnd;
      prevEnd = Math.max(prevEnd, c.start + c.duration);
    }
    return true;
  }
  // Audio track: allow overlaps only for video-linked partner clips on an active transition cut
  const videoTrack = edl.tracks.find(t => t.type === 'video');
  const vClips = videoTrack ? [...videoTrack.items].sort((a, b) => a.start - b.start) : [];
  const boundaries = resolveVideoTrackTransitions(vClips, edl.fps).boundaries;
  let aPrevPrev = 0;
  let aEnd = 0;
  for (let i = 0; i < sortedItems.length; i++) {
    const c = sortedItems[i];
    const prev = i > 0 ? sortedItems[i - 1] : null;
    if (c.start < aEnd - epsilon) {
      const ok = prev?.linkGroupId && c.linkGroupId && boundaries.some(b =>
        b.outgoing.linkGroupId === prev.linkGroupId && b.incoming.linkGroupId === c.linkGroupId &&
        Math.abs((aEnd - c.start) - b.duration) <= TRANSITION_TOLERANCE_SEC);
      if (!ok || c.start < aPrevPrev - 1e-6) return false;
    }
    aPrevPrev = aEnd;
    aEnd = Math.max(aEnd, c.start + c.duration);
  }
  return true;
}

export function setClipTransition(edl, { clipId, transition, exitTransition }) {
  const track = edl.tracks.find(t => t.type === 'video' && t.items.some(i => i.id === clipId));
  if (!track) return { error: 'Transitions apply to video clips only.' };
  const sorted = [...track.items].sort((a, b) => a.start - b.start);
  const idx = sorted.findIndex(c => c.id === clipId);
  const target = sorted[idx];
  const fps = edl.fps || 30;
  const frameSec = 1 / fps;

  if (exitTransition !== undefined) {
    if (exitTransition && exitTransition.type !== 'none' && (!TRANSITION_PRESET_IDS.includes(exitTransition.type) || exitTransition.type !== 'fade')) {
      return { error: 'Clip exit supports Fade Out only.' };
    }
    const normExit = exitTransition ? normalizeTransition({ ...exitTransition, mode: 'out' }) : { type: 'none', duration: 0 };
    if (normExit.type === 'none' || normExit.duration <= 0) {
      const nextItems = sorted.map(c => {
        if (c !== target) return c;
        const copy = { ...c };
        delete copy.exitTransition;
        return copy;
      });
      return { edl: { ...edl, tracks: edl.tracks.map(t => t === track ? { ...t, items: nextItems } : t) } };
    }
    const nextClip = idx + 1 < sorted.length ? sorted[idx + 1] : null;
    if (nextClip && isBoundaryCutTransition(nextClip.transition)) {
      return { error: 'Remove outgoing cut transition before adding Fade Out.' };
    }
    const inOverlap = transitionIsActive(target.transition) ? target.transition.duration : 0;
    const maxAvail = Math.floor((target.duration - inOverlap - frameSec + 1e-8) * fps) / fps;
    if (maxAvail < MIN_TRANSITION_DURATION - 1e-6) return { error: 'Clip is too short for Fade Out.' };
    normExit.duration = quantizeTransitionDuration(Math.min(normExit.duration, maxAvail), fps);
    const nextItems = sorted.map(c => c === target ? { ...c, exitTransition: normExit } : c);
    return { edl: { ...edl, tracks: edl.tracks.map(t => t === track ? { ...t, items: nextItems } : t) } };
  }

  if (!transition || typeof transition !== 'object') return { error: 'Invalid transition payload.' };
  if (transition.type !== 'none' && !TRANSITION_PRESET_IDS.includes(transition.type)) {
    return { error: 'Unsupported transition preset.' };
  }
  const norm = normalizeTransition(transition);
  const prev = idx > 0 ? sorted[idx - 1] : null;
  const oldOverlap = isBoundaryCutTransition(target.transition) ? target.transition.duration : 0;

  // Shift all downstream video clips from idx forward by deltaRight so intentional gap widths remain preserved
  // and removing a transition later always restores original timing cleanly.
  const downstream = sorted.slice(idx);
  const shiftIds = new Set(downstream.map(c => c.id));
  const shiftLinks = new Set(downstream.map(c => c.linkGroupId).filter(Boolean));

  const applyShift = (deltaRight, nextTx) => {
    const nextTracks = edl.tracks.map(t => {
      if (t === track) {
        return {
          ...t,
          items: sorted.map(c => {
            const shiftedStart = shiftIds.has(c.id) ? Math.max(0, c.start + deltaRight) : c.start;
            if (c.id === target.id) {
              return { ...c, start: shiftedStart, transition: nextTx };
            }
            return shiftedStart !== c.start ? { ...c, start: shiftedStart } : c;
          }),
        };
      }
      if (t.type === 'audio' && shiftLinks.size > 0) {
        return {
          ...t,
          items: t.items.map(c => (c.linkGroupId && shiftLinks.has(c.linkGroupId)
            ? { ...c, start: Math.max(0, c.start + deltaRight) }
            : c)),
        };
      }
      return t;
    });
    const maxEnd = Math.max(0, ...nextTracks.flatMap(t => t.items.map(c => c.start + c.duration)));
    const oldEnd = Math.max(0, ...edl.tracks.flatMap(t => t.items.map(c => c.start + c.duration)));
    const trailingGap = Math.max(0, edl.duration - oldEnd);
    return { edl: { ...edl, duration: maxEnd + trailingGap, tracks: nextTracks } };
  };

  if (norm.type === 'none' || norm.duration <= 0) {
    return applyShift(oldOverlap, { type: 'none', duration: 0 });
  }

  if (norm.type === 'fade' && norm.mode === 'out') {
    const cleared = applyShift(oldOverlap, {type:'none', duration:0});
    return setClipTransition(cleared.edl, {clipId, exitTransition:norm});
  }
  const standaloneFadeIn = norm.type === 'fade' && norm.mode === 'in';
  if (standaloneFadeIn) {
    const outOverlap = (idx + 1 < sorted.length && isBoundaryCutTransition(sorted[idx + 1].transition))
      ? sorted[idx + 1].transition.duration
      : (transitionIsActive(target.exitTransition) ? target.exitTransition.duration : 0);
    const maxAvail = Math.floor((target.duration - outOverlap - frameSec + 1e-8) * fps) / fps;
    if (maxAvail < MIN_TRANSITION_DURATION - 1e-6) return { error: 'Clip is too short for Fade In.' };
    norm.duration = quantizeTransitionDuration(Math.min(norm.duration, maxAvail), fps);
    return applyShift(oldOverlap, norm);
  }

  if (!prev) return { error: 'Select a cut between two clips (or use Fade In mode) to add a transition.' };
  if (oldOverlap === 0 && Math.abs((prev.start + prev.duration) - target.start) > 1e-4) {
    return { error: 'Clips must touch before adding a cut transition.' };
  }
  if (transitionIsActive(prev.exitTransition)) return { error: 'Remove the preceding Fade Out before adding a cut transition.' };
  const maxD = maxSafeBoundaryDuration(sorted, idx, fps);
  if (maxD < MIN_TRANSITION_DURATION - 1e-6) {
    return { error: 'Adjacent clips are too short to overlap cleanly.' };
  }
  norm.duration = quantizeTransitionDuration(Math.min(norm.duration, maxD), fps);
  if (norm.duration < MIN_TRANSITION_DURATION - 1e-6) {
    return { error: 'Transition duration is shorter than 0.1s.' };
  }
  const deltaRight = oldOverlap - norm.duration;
  return applyShift(deltaRight, norm);
}

export function applyTransitionToAllCuts(edl, transition) {
  const videoTrack = edl.tracks.find(t => t.type === 'video');
  if (!videoTrack) return { error: 'No video track available.' };
  const sorted = [...videoTrack.items].sort((a, b) => a.start - b.start);
  let cur = edl;
  let count = 0;
  for (let i = 1; i < sorted.length; i++) {
    const clipId = sorted[i].id;
    const res = setClipTransition(cur, { clipId, transition });
    if (res.edl) {
      cur = res.edl;
      count++;
    }
  }
  if (count === 0) return { error: 'No eligible clip cuts found to apply this transition.' };
  return { edl: cur, updatedCount: count };
}

export function editSingleItem(edl, { id, type, time, rightId, speed, speedCurve, transform, keyframes, volume, muted, fadeIn, fadeOut, targetTrackId, color, transition, exitTransition, enabled, params, phaseOffset }) {
  const invalid = checkReferences(edl);
  if (invalid) return { error: invalid };
  const track = edl.tracks.find(track => track.items.some(item => item.id === id));
  if (!track) return { error: 'Select a clip first.' };
  const item = track.items.find(item => item.id === id);
  const media = track.type === 'video' || track.type === 'audio';
  let replacements = [];
  if (type === 'effect') {
    if (track.type !== 'effect') return { error: 'Select a timeline effect first.' };
    let destTrack = track;
    if (targetTrackId && targetTrackId !== track.id) {
      destTrack = edl.tracks.find(t => t.id === targetTrackId && t.type === 'effect');
      if (!destTrack) return { error: 'Target effect track not found.' };
    }
    const nextStart = time !== undefined ? Math.max(0, time) : item.start;
    if (nextStart + item.duration > edl.duration + epsilon) {
      return { error: 'Effect cannot extend beyond timeline duration.' };
    }
    const next = { ...item, start: nextStart };
    if (enabled !== undefined) next.enabled = Boolean(enabled);
    if (phaseOffset !== undefined) {
      if (typeof phaseOffset !== 'number' || !Number.isFinite(phaseOffset) || phaseOffset < 0) {
        return { error: 'Invalid effect phase offset.' };
      }
      next.phaseOffset = phaseOffset;
    }
    if (params !== undefined) {
      const merged = params === null ? {} : { ...(item.params ?? {}), ...params };
      const clean = sanitizeEffectParams(item.type, merged);
      if (clean?.error) return clean;
      next.params = clean;
    }
    if (destTrack !== track || nextStart !== item.start) {
      if (destTrack.items.some(other => other !== item && other.start < next.start + next.duration - epsilon &&
          next.start < other.start + other.duration - epsilon)) {
        return { error: 'Effects on this track cannot overlap.' };
      }
    }
    const nextTracks = edl.tracks.map(t => {
      if (destTrack === track) {
        return t === track ? { ...t, items: t.items.map(c => c === item ? next : c).sort((a, b) => a.start - b.start) } : t;
      }
      if (t === track) return { ...t, items: t.items.filter(c => c !== item) };
      if (t === destTrack) return { ...t, items: [...t.items, next].sort((a, b) => a.start - b.start) };
      return t;
    });
    const candidate = { ...edl, tracks: nextTracks };
    const stackErr = validateEffectStackBounds(candidate);
    if (stackErr) return { error: stackErr };
    return { edl: candidate };
  }
  if (type === 'audio') {
    if (!media) return { error: 'Audio controls require a media clip.' };
    let destTrack = track;
    if (targetTrackId && targetTrackId !== track.id) {
      if (track.type !== 'audio') return { error: 'Only audio clips can move between audio tracks.' };
      destTrack = edl.tracks.find(t => t.id === targetTrackId && t.type === 'audio');
      if (!destTrack) return { error: 'Target audio track not found.' };
    }
    const nextStart = time !== undefined ? Math.max(0, time) : item.start;
    const next = { ...item, start: nextStart };
    if (volume !== undefined) {
      if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < MIN_CLIP_VOLUME || volume > MAX_CLIP_VOLUME) {
        return { error: `Volume must be between ${MIN_CLIP_VOLUME} and ${MAX_CLIP_VOLUME}.` };
      }
      next.volume = volume;
    }
    if (muted !== undefined) next.muted = Boolean(muted);
    if (fadeIn !== undefined) {
      if (typeof fadeIn !== 'number' || !Number.isFinite(fadeIn) || fadeIn < 0) return { error: 'Invalid fade-in.' };
      next.fadeIn = clamp(fadeIn, 0, Math.max(0, next.duration - (fadeOut ?? next.fadeOut ?? 0)));
    }
    if (fadeOut !== undefined) {
      if (typeof fadeOut !== 'number' || !Number.isFinite(fadeOut) || fadeOut < 0) return { error: 'Invalid fade-out.' };
      next.fadeOut = clamp(fadeOut, 0, Math.max(0, next.duration - (next.fadeIn ?? 0)));
    }
    if ((next.fadeIn ?? 0) + (next.fadeOut ?? 0) > next.duration + 1e-6) {
      return { error: 'Fade durations exceed clip length.' };
    }
    if (destTrack !== track || nextStart !== item.start) {
      if (destTrack.items.some(other => other !== item && other.start < next.start + next.duration - epsilon &&
          next.start < other.start + other.duration - epsilon)) {
        return { error: 'Clips on this track cannot overlap.' };
      }
    }
    const tracks = edl.tracks.map(t => {
      if (destTrack === track) {
        return t === track ? { ...t, items: t.items.map(c => c === item ? next : c).sort((a, b) => a.start - b.start) } : t;
      }
      if (t === track) return { ...t, items: t.items.filter(c => c !== item) };
      if (t === destTrack) return { ...t, items: [...t.items, next].sort((a, b) => a.start - b.start) };
      return t;
    });
    const maxEnd = Math.max(0, ...tracks.flatMap(t => t.items.map(clip => clip.start + clip.duration)));
    return { edl: { ...edl, duration: maxEnd, tracks } };
  }
  if (type === 'speed' || type === 'speedCurve') {
    if (!media || item.reverse) {
      return { error: 'Speed controls require a forward media clip.' };
    }
    const base = { ...item };
    delete base.speedCurve;
    let nextClip;
    if (type === 'speed') {
      if (typeof speed !== 'number' || !Number.isFinite(speed) || speed < MIN_CLIP_SPEED || speed > MAX_CLIP_SPEED) {
        return { error: `Speed must be between ${MIN_CLIP_SPEED}x and ${MAX_CLIP_SPEED}x.` };
      }
      nextClip = { ...base, speed };
    } else if (speedCurve === null || speedCurve === undefined) {
      nextClip = { ...base, speed: item.speed ?? 1 };
    } else {
      nextClip = { ...base, speedCurve };
    }
    let compiled;
    try {
      if (nextClip.speedCurve) nextClip.speedCurve = prepareSpeedCurve(nextClip);
      compiled = compileClipTiming(nextClip);
    } catch (error) {
      return { error: error.message || 'Invalid speed curve.' };
    }
    if (compiled.duration <= 0 || compiled.duration + epsilon < 1 / edl.fps) {
      return { error: 'Clip becomes shorter than one output frame.' };
    }
    const nextKf = item.keyframes ? scaleKeyframesToDuration(item.keyframes, item.duration, compiled.duration) : undefined;
    const fadeInClamped = Math.min(item.fadeIn ?? 0, compiled.duration);
    const fadeOutClamped = Math.min(item.fadeOut ?? 0, Math.max(0, compiled.duration - fadeInClamped));
    const updated = {
      ...nextClip,
      duration: compiled.duration,
      ...(item.fadeIn !== undefined && { fadeIn: fadeInClamped }),
      ...(item.fadeOut !== undefined && { fadeOut: fadeOutClamped }),
      ...(nextKf ? { keyframes: nextKf } : {}),
    };
    const items = reflowTrackItems(track.items, item, updated);
    const tracks = edl.tracks.map(t => t === track
      ? { ...t, items: t.type === 'video' ? reconcileVideoItemsTransitions(items, edl.fps) : items }
      : t);
    const maxEnd = Math.max(0, ...tracks.flatMap(t => t.items.map(clip => clip.start + clip.duration)));
    return { edl: { ...edl, duration: maxEnd > 0 ? maxEnd : edl.duration, tracks } };
  }
  if (type === 'transform' || type === 'keyframes') {
    if (!media && !(type === 'keyframes' && track.type === 'effect')) {
      return { error: 'Transform and keyframes require a media clip.' };
    }
    const next = { ...item };
    if (transform !== undefined) {
      if (track.type !== 'video') return { error: 'Transform requires a video clip.' };
      const merged = { ...(item.transform ?? IDENTITY_TRANSFORM), ...transform };
      for (const prop of KEYFRAME_PROPERTIES) {
        const [min, max] = TRANSFORM_BOUNDS[prop];
        const val = merged[prop];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
          return { error: `Invalid transform ${prop}.` };
        }
      }
      next.transform = merged;
    }
    if (keyframes !== undefined) {
      try {
        const clean = {};
        const isEffect = track.type === 'effect';
        const allowedProps = isEffect ? EFFECT_KEYFRAME_PARAMS : ALL_KEYFRAME_PROPERTIES;
        for (const [prop, frames] of Object.entries(keyframes || {})) {
          if (!allowedProps.includes(prop)) return { error: `Unsupported keyframe property ${prop}.` };
          if (!isEffect && track.type !== 'video' && prop !== 'volume') return { error: `Keyframe ${prop} requires a video clip.` };
          if (!Array.isArray(frames) || frames.length === 0) continue;
          if (frames.length > MAX_KEYFRAMES_PER_PROPERTY) return { error: `Too many ${prop} keyframes.` };
          const [min, max] = isEffect
            ? EFFECT_PARAM_BOUNDS[prop]
            : (prop === 'volume' ? VOLUME_BOUNDS : TRANSFORM_BOUNDS[prop]);
          let prevT = -1;
          clean[prop] = frames.map(kf => {
            if (typeof kf?.t !== 'number' || !Number.isFinite(kf.t) || kf.t < 0 || kf.t > item.duration + 1e-4) {
              throw new Error(`Keyframe time out of range for ${prop}.`);
            }
            if (kf.t <= prevT + 1e-6) throw new Error(`Duplicate or unordered keyframe time for ${prop}.`);
            prevT = kf.t;
            if (typeof kf?.v !== 'number' || !Number.isFinite(kf.v) || kf.v < min || kf.v > max) {
              throw new Error(`Keyframe value out of range for ${prop}.`);
            }
            const ease = kf.ease ?? 'linear';
            if (!KEYFRAME_EASES.includes(ease)) throw new Error(`Invalid keyframe easing ${ease}.`);
            const range = kf.easeRange;
            if (range && (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite) ||
                range[0] < 0 || range[0] >= range[1] || range[1] > 1)) throw new Error('Invalid easing interval.');
            return { t: clamp(kf.t, 0, item.duration), v: kf.v, ease, ...(range && { easeRange: range }) };
          });
        }
        if (Object.keys(clean).length > 0) next.keyframes = clean;
        else delete next.keyframes;
      } catch (error) {
        return { error: error.message || 'Invalid keyframes.' };
      }
    }
    const items = track.items.map(clip => clip === item ? next : clip);
    const tracks = edl.tracks.map(t => t === track ? { ...t, items } : t);
    return { edl: { ...edl, tracks } };
  }
  if (type === 'color') {
    if (track.type !== 'video') return { error: 'Color grading requires a video clip.' };
    const clean = sanitizeClipColor(color === null ? null : { ...(item.color ?? DEFAULT_COLOR_GRADE), ...color });
    if (clean?.error) return clean;
    const next = { ...item };
    if (clean) next.color = clean;
    else delete next.color;
    const items = track.items.map(clip => clip === item ? next : clip);
    const tracks = edl.tracks.map(t => t === track ? { ...t, items } : t);
    return { edl: { ...edl, tracks } };
  }
  if (type === 'transition') {
    return setClipTransition(edl, { clipId: id, transition, exitTransition });
  }
  if (type !== 'delete') {
    if (!Number.isFinite(time)) return { error: 'Invalid timeline time.' };
    const end = item.start + item.duration;
    const offset = time - item.start;
    if (type !== 'move' && item.reverse) {
      return { error: 'This edit would change effect timing.' };
    }
    if (type === 'move') {
      const moved = { ...item, start: time };
      if (track.type === 'video' && isBoundaryCutTransition(moved.transition)) {
        moved.transition = { type: 'none', duration: 0 };
      }
      replacements = [moved];
    } else if (type === 'left' || type === 'right' || type === 'split') {
      if (type === 'split' && (offset <= 0 || offset >= item.duration)) return { error: 'Outside source range.' };
      if (type === 'split' && track.type === 'video') {
        const sortedV = [...track.items].sort((a, b) => a.start - b.start);
        const curVIdx = sortedV.indexOf(item);
        const nextV = curVIdx >= 0 && curVIdx + 1 < sortedV.length ? sortedV[curVIdx + 1] : null;
        if ((isBoundaryCutTransition(item.transition) && offset <= item.transition.duration + 1 / edl.fps) ||
            (nextV && isBoundaryCutTransition(nextV.transition) && time >= nextV.start - 1 / edl.fps)) {
          return { error: 'Cannot split inside an active transition overlap.' };
        }
      }
      const sourceTime = item.in + resolveSourceOffset(item, offset);
      if (type === 'left') {
        const sliced = withClipSlices(item, {
          start: time, duration: end - time, inTime: sourceTime, outTime: item.out,
          sliceStartOut: offset, sliceEndOut: item.duration, media,
        });
        if (track.type === 'video' && isBoundaryCutTransition(sliced.transition)) {
          sliced.transition = { type: 'none', duration: 0 };
        }
        replacements = [sliced];
      } else if (type === 'right') {
        const sliced = withClipSlices(item, {
          start: item.start, duration: offset, inTime: item.in, outTime: sourceTime,
          sliceStartOut: 0, sliceEndOut: offset, media,
        });
        delete sliced.exitTransition;
        replacements = [sliced];
      } else {
        if (typeof rightId !== 'string' || !rightId.trim() ||
            edl.tracks.some(track => track.items.some(clip => clip.id === rightId))) {
          return { error: 'Split requires a unique right-hand item ID.' };
        }
        const splitRightLink = item.linkGroupId ? `${item.linkGroupId}_r` : undefined;
        const leftSlice = withClipSlices(item, {
          start: item.start, duration: offset, inTime: item.in, outTime: sourceTime,
          sliceStartOut: 0, sliceEndOut: offset, media,
        });
        delete leftSlice.exitTransition;
        const rightSlice = withClipSlices(item, {
          id: rightId, start: time, duration: end - time, inTime: sourceTime, outTime: item.out,
          sliceStartOut: offset, sliceEndOut: item.duration, media,
        });
        delete rightSlice.transition;
        replacements = [leftSlice, rightSlice];
        if (splitRightLink) replacements[1].linkGroupId = splitRightLink;
      }
    } else return { error: 'Unknown timeline operation.' };
    const asset = edl.assets.find(asset => asset.id === item.assetId);
    for (const clip of replacements) {
      if (clip.start < 0 || clip.duration <= 0 || clip.duration + epsilon < 1 / edl.fps ||
          ((type === 'move' || !media) && clip.start + clip.duration > edl.duration + epsilon)) {
        return { error: 'Outside timeline or shorter than one frame.' };
      }
      if (media && (clip.in < 0 || clip.out > asset.duration || clip.in >= clip.out)) {
        return { error: 'Outside source range.' };
      }
      if (media) {
        try {
          if (Math.abs(compileClipTiming(clip).duration - clip.duration) > 1e-4) {
            return { error: 'Outside source range.' };
          }
        } catch {
          return { error: 'Invalid speed curve timing.' };
        }
      }
    }
    const candidateItems = track.items.flatMap(clip => clip === item ? replacements : [clip]).sort((a, b) => a.start - b.start);
    if (!trackItemsOverlapLegally(edl, track, candidateItems)) {
      return { error: 'Clips on this track cannot overlap.' };
    }
    if (track.type === 'effect') {
      for (const fx of replacements) {
        if (fx.duration < MIN_EFFECT_DURATION - epsilon || fx.duration > MAX_EFFECT_DURATION + epsilon) {
          return { error: `Effect duration must be between ${MIN_EFFECT_DURATION}s and ${MAX_EFFECT_DURATION}s.` };
        }
      }
    }
  }
  const items = track.items.flatMap(clip => clip === item ? replacements : [clip]);
  const finalized = track.type === 'video' ? reconcileVideoItemsTransitions(items, edl.fps) : items;
  const tracks = edl.tracks.map(t => t === track ? { ...t, items: finalized } : t);
  if (track.type === 'effect') {
    const stackErr = validateEffectStackBounds({ ...edl, tracks });
    if (stackErr) return { error: stackErr };
  }
  const maxEnd = Math.max(0, ...tracks.flatMap(t => t.items.map(clip => clip.start + clip.duration)));
  return { edl: { ...edl, duration: maxEnd, tracks } };
}

// Input is a canonical EDL. Return either an immutable replacement or an actionable error.
export function editTimeline(edl, params) {
  const { id, type, skipLink, rightId } = params;
  const targetItem = edl.tracks?.flatMap(t => t.items ?? []).find(i => i.id === id);
  const first = editSingleItem(edl, params);
  if (first.error || skipLink || !targetItem?.linkGroupId ||
      !['move', 'left', 'right', 'split', 'delete', 'speed', 'speedCurve'].includes(type)) {
    return first;
  }
  let nextEdl = first.edl;
  const partners = edl.tracks.flatMap(t => t.items)
    .filter(c => c.id !== id && c.linkGroupId === targetItem.linkGroupId);
  for (let i = 0; i < partners.length; i++) {
    const partner = partners[i];
    const partnerRes = editSingleItem(nextEdl, {
      ...params,
      id: partner.id,
      ...(type === 'split' ? { rightId: `${rightId}_lnk_${i}` } : {}),
    });
    if (partnerRes.error) return { error: partnerRes.error };
    nextEdl = partnerRes.edl;
  }
  return { edl: nextEdl };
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
          targets.push({ kind: 'scene', id: item.id, time: item.start + sourceTimeToOutputOffset(item, cut.time) });
        }
      }
    }
  }
  return targets.filter(target => Number.isFinite(target.time) && target.time >= 0 &&
    (target.kind === 'playhead' || target.time <= edl.duration));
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
  const activeTracks = edl.tracks.filter(track => track.items.length);
  const videoTracks = activeTracks.filter(t => t.type === 'video');
  const audioTracks = edl.tracks.filter(t => t.type === 'audio');
  if (activeTracks.length === 0 || activeTracks.some(t => t.type === 'text') || videoTracks.length > 1) return true;
  if (audioTracks.length > MAX_AUDIO_TRACKS) return true;
  if (validateEffectStackBounds(edl)) return true;
  for (const track of edl.tracks) {
    if (track.type !== 'effect') continue;
    for (const fx of track.items ?? []) {
      if (!EFFECT_PRESET_IDS.includes(fx.type)) return true;
    }
  }
  const videoAssets = edl.assets.filter(a => a.kind === 'video');
  const videoAssetIds = new Set(videoAssets.map(a => a.id));
  const audioAssets = edl.assets.filter(a => a.kind === 'audio' || a.kind === 'sfx');
  if (videoAssets.length < 1 || videoAssets.length > MAX_VIDEO_ASSETS || videoAssets.length + audioAssets.length !== edl.assets.length || audioAssets.length > MAX_AUDIO_ASSETS) {
    return true;
  }
  const [w,h] = edl.resolution;
  const edge = Math.min(w,h);
  const preset = layouts[edl.layout.preset];
  const exp = edl.export;
  if (![720,1080].includes(edge) || (w !== h && Math.max(w,h)*9 !== edge*16) ||
      ![24,30].includes(edl.fps) || exp.width !== w || exp.height !== h || exp.fps !== edl.fps ||
      exp.format !== 'mp4' || exp.bitrate !== null || !preset ||
      JSON.stringify(edl.layout.regions) !== JSON.stringify(preset.map(region => ({ ...region, dstRect: [0,0,w,h] })))) {
    return true;
  }
  const clips = videoTracks[0] ? [...videoTracks[0].items].sort((a,b) => a.start - b.start) : [];
  if (clips.length > 32) return true;
  let totalAudio = 0;
  for (const track of audioTracks) {
    if (track.items.length > MAX_AUDIO_CLIPS_PER_TRACK) return true;
    totalAudio += track.items.length;
    if (totalAudio > MAX_TOTAL_AUDIO_CLIPS) return true;
    const sorted = [...track.items].sort((a,b) => a.start - b.start);
    if (!trackItemsOverlapLegally(edl, track, sorted)) return true;
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      if (Boolean(item.reverse) || (item.transition?.type ?? 'none') !== 'none') return true;
      try {
        if (Math.abs(compileClipTiming(item).duration - item.duration) > 1e-4) return true;
      } catch { return true; }
    }
  }
  if (!trackItemsOverlapLegally(edl, videoTracks[0] ?? { type: 'video', items: [] }, clips)) return true;
  return clips.some(item => {
    if (!videoAssetIds.has(item.assetId) ||
        Boolean(item.reverse) ||
        (item.transition && !TRANSITION_PRESET_IDS.includes(item.transition.type)) ||
        (item.exitTransition && !TRANSITION_PRESET_IDS.includes(item.exitTransition.type)) ||
        (item.transform && String(item.transform.crop ?? '0,0,1,1') !== '0,0,1,1') ||
        Object.keys(item.keyframes ?? {}).some(key => !ALL_KEYFRAME_PROPERTIES.includes(key) && (item.keyframes[key]?.length ?? 0) > 0)) {
      return true;
    }
    try {
      const compiled = compileClipTiming(item);
      return Math.abs(compiled.duration - item.duration) > 1e-4;
    } catch {
      return true;
    }
  });
}
