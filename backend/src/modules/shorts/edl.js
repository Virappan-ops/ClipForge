import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import schema from '../../../../shared/edl/v1.schema.json' with { type: 'json' };
import { compileClipTiming, MAX_CLIP_SPEED, MIN_CLIP_SPEED } from '../../../../shared/edl/timing.mjs';
import { IDENTITY_TRANSFORM, KEYFRAME_PROPERTIES, MAX_KEYFRAMES_PER_PROPERTY, TRANSFORM_BOUNDS, VOLUME_BOUNDS } from '../../../../shared/edl/keyframes.mjs';
import { MAX_AUDIO_ASSETS, MAX_AUDIO_CLIPS_PER_TRACK, MAX_AUDIO_TRACKS, MAX_TOTAL_AUDIO_CLIPS, MAX_TRACK_VOLUME, MIN_CLIP_VOLUME, MAX_CLIP_VOLUME } from '../../../../shared/edl/audio.mjs';
import { COLOR_PARAM_BOUNDS, COLOR_PRESET_IDS } from '../../../../shared/edl/color.mjs';
import {
  EFFECT_KEYFRAME_PARAMS,
  EFFECT_PARAM_BOUNDS,
  EFFECT_PRESET_IDS,
  MAX_EFFECT_DURATION,
  MIN_EFFECT_DURATION,
  collectSortedEffects,
  sanitizeEffectParams,
  validateEffectStackBounds,
} from '../../../../shared/edl/effects.mjs';
import {
  MAX_TRANSITION_DURATION,
  MIN_TRANSITION_DURATION,
  TRANSITION_PARAM_BOUNDS,
  TRANSITION_PRESET_IDS,
  TRANSITION_PRESET_MAP,
  TRANSITION_TOLERANCE_SEC,
  isBoundaryCutTransition,
  maxSafeBoundaryDuration,
  transitionIsActive,
} from '../../../../shared/edl/transitions.mjs';
import layouts from './layouts.json' with { type: 'json' };

const structure = z.fromJSONSchema(schema);
const identity = IDENTITY_TRANSFORM;
const objectId = z.string().regex(/^[0-9a-f]{24}$/);
const legacy = z.strictObject({
  version: z.literal(1), videoId: objectId, momentId: objectId,
  start: z.number().nonnegative(), end: z.number().positive(),
  layout: z.enum(['gameplay_full','blur_fill']), regions: z.array(z.unknown()),
  canvas: z.tuple([z.literal(1080),z.literal(1920)]), audio: z.literal('loudnorm'),
});

function requireEdl(ok, field, message) {
  if (!ok) throw new Error('EDL ' + field + ': ' + message);
}

function unique(ids, where) {
  requireEdl(new Set(ids).size === ids.length, where, 'duplicate ID');
}

function rect([x,y,w,h], where, normalized) {
  requireEdl(x >= 0 && y >= 0 && w > 0 && h > 0, where, 'invalid rectangle');
  if (normalized) requireEdl(x+w <= 1 && y+h <= 1, where, 'crop exceeds source');
}

function checkClip(item, where, track, assets) {
  const asset = assets.get(item.assetId);
  requireEdl(asset, where+'.assetId', 'unknown asset');
  const kinds = track === 'video' ? ['video','image'] : ['audio','sfx','video'];
  requireEdl(kinds.includes(asset.kind), where+'.assetId', 'asset kind incompatible with track');
  requireEdl(item.in < item.out && item.out <= asset.duration, where+'.out', 'invalid source range');
  const speed = item.speed ?? 1;
  requireEdl(speed >= MIN_CLIP_SPEED && speed <= MAX_CLIP_SPEED, where+'.speed', 'speed outside 0.25..8');
  let expectedDuration;
  try {
    expectedDuration = compileClipTiming(item).duration;
  } catch (error) {
    throw new Error('EDL '+where+'.speedCurve: '+error.message, { cause: error });
  }
  requireEdl(Math.abs(expectedDuration - item.duration) <= 1e-5,
    where+'.duration', 'source range and speed disagree');
  requireEdl((item.fadeIn ?? 0)+(item.fadeOut ?? 0) <= item.duration + 1e-6, where+'.fadeIn/fadeOut', 'fades exceed clip');
  const clipVolume = item.volume ?? 1;
  requireEdl(Number.isFinite(clipVolume) && clipVolume >= MIN_CLIP_VOLUME && clipVolume <= MAX_CLIP_VOLUME,
    where+'.volume', `outside ${MIN_CLIP_VOLUME}..${MAX_CLIP_VOLUME}`);
  if (item.transform) {
    rect(item.transform.crop, where+'.transform.crop', true);
    for (const prop of KEYFRAME_PROPERTIES) {
      const [min, max] = TRANSFORM_BOUNDS[prop];
      const val = item.transform[prop];
      requireEdl(Number.isFinite(val) && val >= min && val <= max, where+'.transform.'+prop, `outside ${min}..${max}`);
    }
  }
  for (const [txKey, txObj] of [['transition', item.transition], ['exitTransition', item.exitTransition]]) {
    if (!txObj) continue;
    const txWhere = where + '.' + txKey;
    const { type, duration } = txObj;
    if (txKey === 'exitTransition') {
      requireEdl(track === 'video', txWhere, 'exitTransition is only supported on video clips');
      requireEdl(type === 'none' || (type === 'fade' && (txObj.mode ?? 'out') === 'out'),
        txWhere + '.type', 'exitTransition supports fade out only');
    }
    requireEdl(duration <= item.duration && (type === 'none' ? duration === 0 : duration > 0),
      txWhere + '.duration', 'invalid transition length');
    if (type !== 'none' && duration > 0) {
      requireEdl(duration >= MIN_TRANSITION_DURATION - 1e-6 && duration <= MAX_TRANSITION_DURATION + 1e-6,
        txWhere + '.duration', `duration outside ${MIN_TRANSITION_DURATION}..${MAX_TRANSITION_DURATION}`);
      const pDef = TRANSITION_PRESET_MAP.get(type);
      if (pDef) {
        if (txObj.direction !== undefined && pDef.allowedDirections) {
          requireEdl(pDef.allowedDirections.includes(txObj.direction), txWhere + '.direction', 'unsupported direction for preset');
        }
        if (txObj.mode !== undefined && pDef.allowedModes) {
          requireEdl(pDef.allowedModes.includes(txObj.mode), txWhere + '.mode', 'unsupported mode for preset');
        }
      }
      for (const [param, [min, max]] of Object.entries(TRANSITION_PARAM_BOUNDS)) {
        if (txObj[param] !== undefined) {
          requireEdl(Number.isFinite(txObj[param]) && txObj[param] >= min && txObj[param] <= max,
            txWhere + '.' + param, `outside ${min}..${max}`);
        }
      }
    }
  }
  if (item.color !== undefined) {
    requireEdl(track === 'video', where+'.color', 'color grading is only supported on video clips');
    const c = item.color;
    requireEdl(c && typeof c === 'object' && !Array.isArray(c), where+'.color', 'invalid color object');
    if (c.preset !== undefined) {
      requireEdl(COLOR_PRESET_IDS.includes(c.preset), where+'.color.preset', 'unknown preset');
    }
    for (const [param, [min, max]] of Object.entries(COLOR_PARAM_BOUNDS)) {
      if (c[param] !== undefined) {
        const val = c[param];
        requireEdl(Number.isFinite(val) && val >= min && val <= max, where+'.color.'+param, `outside ${min}..${max}`);
      }
    }
  }
  for (const [property, frames] of Object.entries(item.keyframes ?? {})) {
    const field = where+'.keyframes.'+property;
    requireEdl(frames.length <= MAX_KEYFRAMES_PER_PROPERTY, field, `maximum ${MAX_KEYFRAMES_PER_PROPERTY} keyframes`);
    let previous = -1;
    for (const { t,v,easeRange } of frames) {
      requireEdl(!easeRange || easeRange[0] < easeRange[1], field, 'invalid easing interval');
      requireEdl(t > previous && t <= item.duration, field, 'times must increase within the clip');
      if (Object.hasOwn(TRANSFORM_BOUNDS, property)) {
        const [min, max] = TRANSFORM_BOUNDS[property];
        requireEdl(Number.isFinite(v) && v >= min && v <= max, field, `${property} outside ${min}..${max}`);
      } else if (property === 'volume') {
        requireEdl(Number.isFinite(v) && v >= VOLUME_BOUNDS[0] && v <= VOLUME_BOUNDS[1],
          field, `volume outside ${VOLUME_BOUNDS[0]}..${VOLUME_BOUNDS[1]}`);
      }
      previous = t;
    }
  }
}

function checkEffectItem(item, where) {
  requireEdl(EFFECT_PRESET_IDS.includes(item.type), where + '.type', 'unknown video effect preset');
  requireEdl(item.duration >= MIN_EFFECT_DURATION - 1e-6 && item.duration <= MAX_EFFECT_DURATION + 1e-6,
    where + '.duration', `effect duration outside ${MIN_EFFECT_DURATION}..${MAX_EFFECT_DURATION}`);
  if (item.params !== undefined) {
    const clean = sanitizeEffectParams(item.type, item.params);
    requireEdl(!clean?.error, where + '.params', clean?.error || 'invalid effect params');
  }
  for (const [property, frames] of Object.entries(item.keyframes ?? {})) {
    const field = where + '.keyframes.' + property;
    requireEdl(EFFECT_KEYFRAME_PARAMS.includes(property), field, 'unsupported effect keyframe property');
    requireEdl(frames.length <= MAX_KEYFRAMES_PER_PROPERTY, field, `maximum ${MAX_KEYFRAMES_PER_PROPERTY} keyframes`);
    const bounds = EFFECT_PARAM_BOUNDS[property];
    let previous = -1;
    for (const { t, v, easeRange } of frames) {
      requireEdl(!easeRange || easeRange[0] < easeRange[1], field, 'invalid easing interval');
      requireEdl(t > previous && t <= item.duration, field, 'times must increase within the effect');
      if (bounds) {
        requireEdl(Number.isFinite(v) && v >= bounds[0] && v <= bounds[1],
          field, `${property} outside ${bounds[0]}..${bounds[1]}`);
      }
      previous = t;
    }
  }
}

export function validateEdl(input) {
  const parsed = structure.safeParse(input);
  if (!parsed.success) throw new Error('Invalid EDL: '+z.prettifyError(parsed.error));
  const edl = parsed.data;
  const [w,h] = edl.resolution;
  requireEdl(w === edl.export.width && h === edl.export.height && edl.fps === edl.export.fps,
    'export', 'dimensions and fps must match timeline');
  unique(edl.assets.map(a => a.id), 'assets');
  unique(edl.tracks.map(t => t.id), 'tracks');
  const assets = new Map(edl.assets.map(a => [a.id,a]));
  const itemIds = [];
  for (const track of edl.tracks) {
    for (const item of track.items) {
      itemIds.push(item.id);
      const where = 'tracks['+track.id+'].items['+item.id+']';
      requireEdl(item.start+item.duration <= edl.duration+1e-7, where+'.duration', 'outside timeline');
      if (track.type === 'effect') checkEffectItem(item, where);
      else if (track.type !== 'text') checkClip(item, where, track.type, assets);
    }
  }
  const stackError = validateEffectStackBounds(edl);
  requireEdl(!stackError, 'effects', stackError);
  unique(itemIds, 'items');
  for (const [i,region] of edl.layout.regions.entries()) {
    rect(region.dstRect, 'layout.regions['+i+'].dstRect', false);
    const [x,y,width,height] = region.dstRect;
    requireEdl(x+width <= w && y+height <= h, 'layout.regions['+i+'].dstRect', 'outside canvas');
    if (Array.isArray(region.srcRect)) rect(region.srcRect, 'layout.regions['+i+'].srcRect', true);
  }
  return edl;
}

export function shortEdl({ videoId, momentId, editIdentity = momentId, start, end, layout }, sourceDuration) {
  const duration = end-start;
  return validateEdl({
    version: 1, id: String(editIdentity), fps: 30, resolution: [1080,1920], duration,
    assets: [{ id: 'source', kind: 'video', path: 'video:'+videoId, duration: sourceDuration }],
    tracks: [{ id: 'v1', type: 'video', items: [{ id: 'clip', assetId: 'source', start: 0, duration,
      in: start, out: end, transform: identity, speed: 1, reverse: false, volume: 1, fadeIn: 0, fadeOut: 0,
      transition: { type: 'none', duration: 0 } }] },
    { id: 'a1', type: 'audio', items: [] }, { id: 't1', type: 'text', items: [] }],
    captions: null, layout: { preset: layout, regions: layouts[layout] },
    export: { format: 'mp4', width: 1080, height: 1920, fps: 30, bitrate: null },
  });
}

export function legacyEdit(input) {
  if (typeof input?.layout !== 'string') return null;
  const edl = legacy.parse(input);
  requireEdl(edl.start < edl.end && equal(edl.regions, layouts[edl.layout]), 'legacy range/regions',
    'invalid range or unrecognized layout snapshot');
  return edl;
}

export const MAX_VIDEO_ASSETS = 12;

export function renderTimeline(edl, { allowCaptions = false, allowWatermark = false, allowBrandTemplate = false } = {}) {
  const supported = (ok, field) => requireEdl(ok, field, 'unsupported for CPU rendering');
  supported(allowCaptions || !edl.captions || edl.captions.enabled === false, 'captions');
  supported(allowWatermark || !edl.watermarkKitId, 'watermark');
  supported(allowBrandTemplate || !edl.brandKitId, 'brandTemplate');
  supported(Object.hasOwn(layouts, edl.layout.preset), 'layout.preset');
  const [w,h] = edl.resolution;
  const shortEdge = Math.min(w,h);
  supported([720,1080].includes(shortEdge) && (w === h || Math.max(w,h) * 9 === shortEdge * 16), 'resolution');
  const regions = layouts[edl.layout.preset].map(region => ({ ...region, dstRect: [0,0,w,h] }));
  supported(equal(edl.layout.regions, regions), 'layout.regions (scale preset regions to the canvas)');
  supported([24,30].includes(edl.fps), 'fps');
  supported(edl.export.format === 'mp4', 'export.format');
  supported(edl.export.bitrate === null, 'export.bitrate');
  const clips = [];
  const audioTracks = [];
  const audioClips = [];
  const effectTracks = [];
  let videoTrack = null;
  for (const track of edl.tracks) {
    if (track.type === 'effect') {
      effectTracks.push(track);
      continue;
    }
    const trackVol = track.volume ?? 1;
    supported(Number.isFinite(trackVol) && trackVol >= 0 && trackVol <= MAX_TRACK_VOLUME,
      'tracks['+track.id+'].volume');
    if (track.type === 'audio') {
      supported(audioTracks.length < MAX_AUDIO_TRACKS, 'tracks['+track.id+'] (maximum '+MAX_AUDIO_TRACKS+' audio tracks)');
      audioTracks.push(track);
      const trackAudioItems = [];
      for (const item of track.items) {
        const where = 'tracks['+track.id+'].items['+item.id+']';
        supported(trackAudioItems.length < MAX_AUDIO_CLIPS_PER_TRACK, where+' (maximum '+MAX_AUDIO_CLIPS_PER_TRACK+' clips per audio track)');
        supported(audioClips.length < MAX_TOTAL_AUDIO_CLIPS, where+' (maximum '+MAX_TOTAL_AUDIO_CLIPS+' audio clips)');
        supported((item.reverse ?? false) === false, where+'.reverse');
        const speed = item.speed ?? 1;
        supported(speed >= MIN_CLIP_SPEED && speed <= MAX_CLIP_SPEED, where+'.speed');
        supported(!item.transition || item.transition.type === 'none', where+'.transition');
        trackAudioItems.push(item);
        audioClips.push(item);
      }
      trackAudioItems.sort((a,b) => a.start - b.start);
      continue;
    }
    for (const item of track.items) {
      const where = 'tracks['+track.id+'].items['+item.id+']';
      supported(track.type === 'video', where+' ('+track.type+' track)');
      supported(!videoTrack || videoTrack === track, where+' (additional video track)');
      videoTrack = track;
      supported(clips.length < 32, where+' (maximum 32 clips)');
      supported((item.reverse ?? false) === false, where+'.reverse');
      const speed = item.speed ?? 1;
      supported(speed >= MIN_CLIP_SPEED && speed <= MAX_CLIP_SPEED, where+'.speed');
      supported(!item.transform || equal(item.transform.crop, identity.crop), where+'.transform.crop');
      supported(!item.transition || TRANSITION_PRESET_IDS.includes(item.transition.type), where+'.transition');
      supported(!item.exitTransition || TRANSITION_PRESET_IDS.includes(item.exitTransition.type), where+'.exitTransition');
      clips.push(item);
    }
  }
  supported(clips.length + audioClips.length > 0, 'tracks (at least one video clip required)');
  clips.sort((a,b) => a.start - b.start);
  const frameSec = 1 / edl.fps;
  const linkedBoundaries = [];
  let prevPrevEnd = 0;
  let end = 0;
  for (let i = 0; i < clips.length; i++) {
    const clip = clips[i];
    const where = 'tracks[' + (videoTrack?.id ?? 'v1') + '].items[' + clip.id + ']';
    const nextClip = i + 1 < clips.length ? clips[i + 1] : null;
    const isCut = isBoundaryCutTransition(clip.transition);
    if (isCut) {
      supported(i > 0, where + '.transition (requires a preceding video clip)');
      const prev = clips[i - 1];
      const overlap = end - clip.start;
      supported(Math.abs(overlap - clip.transition.duration) <= TRANSITION_TOLERANCE_SEC,
        where + '.transition (overlap must match transition duration)');
      supported(clip.start >= prevPrevEnd - 1e-6, 'item ' + clip.id + ' (overlapping additional clip)');
      const cap = maxSafeBoundaryDuration(clips, i, edl.fps);
      supported(clip.transition.duration <= cap + 1e-6, where + '.transition (exceeds adjacent clip capacity)');
      if (prev.linkGroupId && clip.linkGroupId) {
        linkedBoundaries.push({
          prevLink: prev.linkGroupId,
          curLink: clip.linkGroupId,
          duration: clip.transition.duration,
        });
      }
    } else {
      supported(clip.start >= end - 1e-9, 'item '+clip.id+' (overlapping additional clip)');
      if (transitionIsActive(clip.transition)) {
        supported(clip.transition.type === 'fade' && clip.transition.mode === 'in',
          where + '.transition (only Fade In works without an adjacent preceding clip)');
        supported(clip.transition.duration <= clip.duration - frameSec + 1e-6,
          where + '.transition (exceeds clip duration)');
      }
    }
    if (transitionIsActive(clip.exitTransition)) {
      const nextOverlap = nextClip && isBoundaryCutTransition(nextClip.transition)
        ? nextClip.transition.duration
        : 0;
      const inOverlap = isCut ? clip.transition.duration : (transitionIsActive(clip.transition) ? clip.transition.duration : 0);
      supported(nextOverlap <= 1e-6, where + '.exitTransition (conflicts with outgoing cut transition)');
      supported(clip.exitTransition.duration <= clip.duration - inOverlap - frameSec + 1e-6,
        where + '.exitTransition (exceeds clip duration)');
    }
    prevPrevEnd = end;
    end = Math.max(end, clip.start + clip.duration);
  }
  for (const aTrack of audioTracks) {
    const sortedAudio = [...aTrack.items].sort((a, b) => a.start - b.start);
    let aPrevPrevEnd = 0;
    let aEnd = 0;
    for (let j = 0; j < sortedAudio.length; j++) {
      const clip = sortedAudio[j];
      const prev = j > 0 ? sortedAudio[j - 1] : null;
      if (clip.start < aEnd - 1e-9) {
        const matched = prev?.linkGroupId && clip.linkGroupId && linkedBoundaries.some(b =>
          b.prevLink === prev.linkGroupId && b.curLink === clip.linkGroupId &&
          Math.abs((aEnd - clip.start) - b.duration) <= TRANSITION_TOLERANCE_SEC);
        supported(matched && clip.start >= aPrevPrevEnd - 1e-6, 'item ' + clip.id + ' (overlapping audio clip)');
      }
      aPrevPrevEnd = aEnd;
      aEnd = Math.max(aEnd, clip.start + clip.duration);
    }
  }
  const videoAssets = edl.assets.filter(a => a.kind === 'video');
  const audioAssets = edl.assets.filter(a => a.kind === 'audio' || a.kind === 'sfx');
  supported(videoAssets.length >= 1 && videoAssets.length <= MAX_VIDEO_ASSETS &&
    videoAssets.length + audioAssets.length === edl.assets.length,
    `assets (1..${MAX_VIDEO_ASSETS} video sources supported)`);
  supported(audioAssets.length <= MAX_AUDIO_ASSETS, 'assets (maximum '+MAX_AUDIO_ASSETS+' audio assets)');
  const [asset] = videoAssets;
  const stackErr = validateEffectStackBounds(edl);
  supported(!stackErr, `effects (${stackErr || 'invalid'})`);
  const effects = collectSortedEffects(edl);
  return { clips, videoTrack, audioTracks, audioClips, effectTracks, effects, asset, videoAssets, audioAssets };
}

export function renderClip(edl) {
  const { clips, asset } = renderTimeline(edl);
  const [clip] = clips;
  requireEdl(clips.length === 1 && clip.start === 0 && clip.duration === edl.duration &&
    equal(edl.resolution, [1080,1920]) && edl.fps === 30, 'tracks', 'unsupported for approved Short');
  return { clip, asset };
}

export function checkApprovedEdit(edit, row, video, momentExists, ownedAudioAssets, ownedVideoAssets) {
  const manual = row.renderKind === 'manual' && !row.momentId;
  const identity = String(manual ? row._id : row.momentId);
  requireEdl(edit && (manual || momentExists), 'ownership', 'missing owned Edit or Moment');
  if (row.renderRevision != null) {
    requireEdl(edit.version === row.renderRevision, 'revision', 'saved export revision changed');
    const edl = validateEdl(edit.edl);
    const { asset, videoAssets, audioAssets } = renderTimeline(edl, { allowCaptions: true, allowWatermark: true, allowBrandTemplate: true });
    requireEdl(edl.id === identity && asset.path === 'video:'+video._id,
      'source', 'Edit does not match the owned Short source');
    const extraVideos = videoAssets.slice(1);
    if (extraVideos.length > 0) {
      requireEdl(ownedVideoAssets instanceof Map, 'source', 'owned video sources could not be verified');
      for (const vAsset of extraVideos) {
        const vidId = /^video:([0-9a-f]{24})$/.exec(vAsset.path)?.[1];
        const owned = vidId && ownedVideoAssets.get(vidId);
        requireEdl(owned && owned.status !== 'deleting' && Number.isFinite(owned.meta?.duration) &&
          Math.abs(owned.meta.duration - vAsset.duration) <= 1e-3,
          'source', 'Edit references unavailable or unauthorized secondary video source');
      }
    }
    if (audioAssets.length > 0) {
      requireEdl(ownedAudioAssets instanceof Map, 'audio', 'owned audio assets could not be verified');
      for (const aAsset of audioAssets) {
        const assetId = /^audio:([0-9a-f]{24})$/.exec(aAsset.path)?.[1];
        const owned = assetId && ownedAudioAssets.get(assetId);
        requireEdl(owned && owned.kind === aAsset.kind && Math.abs((owned.meta?.duration ?? -1) - aAsset.duration) <= 1e-4,
          'audio', 'Edit references unavailable or unauthorized audio asset');
      }
    }
    return;
  }
  const old = legacyEdit(edit.edl);
  if (old) {
    requireEdl(!manual && old.videoId === String(video._id) && old.momentId === String(row.momentId) &&
      old.start === row.sourceStart && old.end === row.sourceEnd && old.layout === row.layout,
    'legacy', 'Edit does not match approved Short');
    return;
  }
  const edl = validateEdl(edit.edl);
  const { clip, asset } = renderClip(edl);
  requireEdl(edl.id === identity && asset.path === 'video:'+video._id &&
    clip.in === row.sourceStart && clip.out === row.sourceEnd && edl.layout.preset === row.layout,
  'source', 'Edit does not match approved Short');
}
