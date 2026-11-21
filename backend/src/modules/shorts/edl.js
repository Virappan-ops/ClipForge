import { isDeepStrictEqual as equal } from 'node:util';
import { z } from 'zod';
import schema from '../../../../shared/edl/v1.schema.json' with { type: 'json' };
import layouts from './layouts.json' with { type: 'json' };

const structure = z.fromJSONSchema(schema);
const identity = { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1, crop: [0,0,1,1] };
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
  requireEdl(Math.abs((item.out-item.in)/(item.speed ?? 1)-item.duration) <= 1e-7,
    where+'.duration', 'source range and speed disagree');
  requireEdl((item.fadeIn ?? 0)+(item.fadeOut ?? 0) <= item.duration, where+'.fadeIn/fadeOut', 'fades exceed clip');
  if (item.transform) rect(item.transform.crop, where+'.transform.crop', true);
  if (item.transition) {
    const { type, duration } = item.transition;
    requireEdl(duration <= item.duration && (type === 'none' ? duration === 0 : duration > 0),
      where+'.transition.duration', 'invalid transition length');
  }
  for (const [property, frames] of Object.entries(item.keyframes ?? {})) {
    let previous = -1;
    for (const { t,v } of frames) {
      const field = where+'.keyframes.'+property;
      requireEdl(t > previous && t <= item.duration, field, 'times must increase within the clip');
      if (property === 'scale') requireEdl(v > 0, field, 'scale must be positive');
      if (property === 'opacity') requireEdl(v >= 0 && v <= 1, field, 'opacity outside 0..1');
      if (property === 'volume') requireEdl(v >= 0, field, 'negative volume');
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
      if (track.type !== 'text') checkClip(item, where, track.type, assets);
    }
  }
  unique(itemIds, 'items');
  for (const [i,region] of edl.layout.regions.entries()) {
    rect(region.dstRect, 'layout.regions['+i+'].dstRect', false);
    const [x,y,width,height] = region.dstRect;
    requireEdl(x+width <= w && y+height <= h, 'layout.regions['+i+'].dstRect', 'outside canvas');
    if (Array.isArray(region.srcRect)) rect(region.srcRect, 'layout.regions['+i+'].srcRect', true);
  }
  return edl;
}

export function shortEdl({ videoId, momentId, start, end, layout }, sourceDuration) {
  const duration = end-start;
  return validateEdl({
    version: 1, id: String(momentId), fps: 30, resolution: [1080,1920], duration,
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

export function renderTimeline(edl, { allowCaptions = false, allowWatermark = false } = {}) {
  const supported = (ok, field) => requireEdl(ok, field, 'unsupported for CPU rendering');
  supported(allowCaptions || !edl.captions || edl.captions.enabled === false, 'captions');
  supported(allowWatermark || !edl.watermarkKitId, 'watermark');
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
  let videoTrack;
  for (const track of edl.tracks) {
    for (const item of track.items) {
      const where = 'tracks['+track.id+'].items['+item.id+']';
      supported(track.type === 'video', where+' ('+track.type+' track)');
      supported(!videoTrack || videoTrack === track, where+' (additional video track)');
      videoTrack = track;
      supported(clips.length < 32, where+' (maximum 32 clips)');
      for (const [field, neutral] of Object.entries({ speed:1, reverse:false, volume:1, fadeIn:0, fadeOut:0 })) {
        supported((item[field] ?? neutral) === neutral, where+'.'+field);
      }
      supported(!item.transform || equal(item.transform, identity), where+'.transform');
      supported(Object.values(item.keyframes ?? {}).every(frames => !frames.length), where+'.keyframes');
      supported(!item.transition || item.transition.type === 'none', where+'.transition');
      clips.push(item);
    }
  }
  supported(clips.length, 'tracks (at least one video clip required)');
  clips.sort((a,b) => a.start - b.start);
  let end = 0;
  for (const clip of clips) {
    supported(clip.start >= end - 1e-9, 'item '+clip.id+' (overlapping additional clip)');
    end = clip.start + clip.duration;
  }
  const [asset] = edl.assets;
  supported(edl.assets.length === 1 && asset.kind === 'video', 'assets (one original video required)');
  return { clips, asset };
}

export function renderClip(edl) {
  const { clips, asset } = renderTimeline(edl);
  const [clip] = clips;
  requireEdl(clips.length === 1 && clip.start === 0 && clip.duration === edl.duration &&
    equal(edl.resolution, [1080,1920]) && edl.fps === 30, 'tracks', 'unsupported for approved Short');
  return { clip, asset };
}

export function checkApprovedEdit(edit, row, video, momentExists) {
  requireEdl(edit && momentExists, 'ownership', 'missing owned Edit or Moment');
  if (row.renderRevision != null) {
    requireEdl(edit.version === row.renderRevision, 'revision', 'saved export revision changed');
    const edl = validateEdl(edit.edl);
    const { asset } = renderTimeline(edl, { allowCaptions: true, allowWatermark: true });
    requireEdl(edl.id === String(row.momentId) && asset.path === 'video:'+video._id,
      'source', 'Edit does not match the owned Short source');
    return;
  }
  const old = legacyEdit(edit.edl);
  if (old) {
    requireEdl(old.videoId === String(video._id) && old.momentId === String(row.momentId) &&
      old.start === row.sourceStart && old.end === row.sourceEnd && old.layout === row.layout,
    'legacy', 'Edit does not match approved Short');
    return;
  }
  const edl = validateEdl(edit.edl);
  const { clip, asset } = renderClip(edl);
  requireEdl(edl.id === String(row.momentId) && asset.path === 'video:'+video._id &&
    clip.in === row.sourceStart && clip.out === row.sourceEnd && edl.layout.preset === row.layout,
  'source', 'Edit does not match approved Short');
}
