import { evaluateClipTransform } from '../../../../shared/edl/keyframes.mjs';
import { outputTimeToSourceTime } from '../../../../shared/edl/timing.mjs';
import { computeTrackAudibility, evaluateClipGain } from '../../../../shared/edl/audio.mjs';
import {
  evaluateVideoTrackAtTime,
  resolveClipTransitionAudioWindow,
} from '../../../../shared/edl/transitions.mjs';

export function videoId(asset) {
  return /^video:([0-9a-f]{24})$/.exec(asset?.path)?.[1];
}

export function assetIdFromPath(asset) {
  return /^audio:([0-9a-f]{24})$/.exec(asset?.path)?.[1];
}

export function mediaRef(asset) {
  const vid = videoId(asset);
  if (vid) return { id: vid, resourceType: 'video' };
  const aid = assetIdFromPath(asset);
  if (aid) return { id: aid, resourceType: 'asset' };
  return null;
}

export function activeItems(edl, time) {
  const { map: trackAudible } = computeTrackAudibility(edl.tracks);
  return edl.tracks.flatMap(track => track.items.filter(item =>
    time >= item.start && time < item.start + item.duration).map(item => {
    const media = track.type !== 'text';
    const timing = media && item.speedCurve && Number.isFinite(item.out)
      ? outputTimeToSourceTime(item, time)
      : { sourceTime: (item.in ?? 0) + (time - item.start) * (item.speed ?? 1), instantSpeed: item.speed ?? 1 };
    const transform = track.type === 'video' ? evaluateClipTransform(item, time - item.start) : null;
    const asset = edl.assets.find(a => a.id === item.assetId);
    const audible = trackAudible.get(track.id) ?? true;
    const crossfades = media ? resolveClipTransitionAudioWindow(edl, track, item) : undefined;
    const gain = media ? evaluateClipGain(item, track, audible, time - item.start, crossfades) : 0;
    return {
      track: track.type,
      trackObj: track,
      item,
      asset,
      resourceRef: mediaRef(asset),
      sourceTime: timing.sourceTime,
      instantSpeed: timing.instantSpeed,
      transform,
      trackAudible: audible,
      gain,
    };
  }));
}

export function activeTransitionState(edl, time) {
  const videoTrack = edl?.tracks?.find(t => t.type === 'video');
  if (!videoTrack) return { kind: 'empty', standaloneFades: [] };
  const sorted = [...videoTrack.items].sort((a, b) => a.start - b.start);
  return evaluateVideoTrackAtTime(sorted, time, edl.fps);
}
