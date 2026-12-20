import { evaluateKeyframeTrack } from './keyframes.mjs';

export const MIN_CLIP_VOLUME = 0;
export const MAX_CLIP_VOLUME = 4;
export const MAX_TRACK_VOLUME = 4;
export const MAX_AUDIO_TRACKS = 8;
export const MAX_AUDIO_CLIPS_PER_TRACK = 32;
export const MAX_TOTAL_AUDIO_CLIPS = 32;
export const MAX_AUDIO_ASSETS = 16;
export const AUDIO_LIMITER_THRESHOLD = 0.98;
export const AUDIO_DB_FLOOR = -96;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function dbToGain(db) {
  if (!Number.isFinite(db) || db <= AUDIO_DB_FLOOR) return 0;
  return 10 ** (db / 20);
}

export function gainToDb(gain) {
  if (!Number.isFinite(gain) || gain <= 0) return AUDIO_DB_FLOOR;
  return Math.max(AUDIO_DB_FLOOR, 20 * Math.log10(gain));
}

export function clipEmitsAudio(track, clip) {
  if (!track || !clip || track.type === 'text') return false;
  if (track.type === 'audio') return true;
  return clip.audioDetached !== true;
}

export function computeTrackAudibility(tracks) {
  const audioTracks = tracks.filter(t => t.type === 'video' || t.type === 'audio');
  const anySolo = audioTracks.some(t => t.solo === true);
  const map = new Map();
  for (const track of audioTracks) {
    const audible = track.muted !== true && (!anySolo || track.solo === true);
    map.set(track.id, audible);
  }
  return { anySolo, map };
}

export function evaluateClipFade(clip, localTime, { crossfadeIn = 0, crossfadeOut = 0 } = {}) {
  const dur = clip.duration;
  if (!Number.isFinite(dur) || dur <= 0) return 0;
  const t = clamp(localTime, 0, dur);
  let factor = 1;
  if (clip.fadeIn > 0 && t < clip.fadeIn) {
    factor *= clamp(t / clip.fadeIn, 0, 1);
  }
  if (clip.fadeOut > 0 && dur - t < clip.fadeOut) {
    factor *= clamp((dur - t) / clip.fadeOut, 0, 1);
  }
  if (crossfadeIn > 0 && t < crossfadeIn) {
    factor *= Math.sin(clamp(t / crossfadeIn, 0, 1) * (Math.PI / 2));
  }
  if (crossfadeOut > 0 && dur - t < crossfadeOut) {
    const u = clamp((t - (dur - crossfadeOut)) / crossfadeOut, 0, 1);
    factor *= Math.cos(u * (Math.PI / 2));
  }
  return factor;
}

export function evaluateVolumeEnvelope(clip, localTime, crossfades) {
  const base = clamp(clip.volume ?? 1, MIN_CLIP_VOLUME, MAX_CLIP_VOLUME);
  const frames = clip.keyframes?.volume;
  const vol = Array.isArray(frames) && frames.length > 0
    ? clamp(evaluateKeyframeTrack(frames, localTime, base), MIN_CLIP_VOLUME, MAX_CLIP_VOLUME)
    : base;
  return vol * evaluateClipFade(clip, localTime, crossfades);
}

export function evaluateClipGain(clip, track, trackAudible, localTime, crossfades) {
  if (!trackAudible || clip.muted === true || !clipEmitsAudio(track, clip)) return 0;
  const trackGain = clamp(track?.volume ?? 1, MIN_CLIP_VOLUME, MAX_TRACK_VOLUME);
  return clamp(evaluateVolumeEnvelope(clip, localTime, crossfades) * trackGain, 0, MAX_CLIP_VOLUME * MAX_TRACK_VOLUME);
}

export function clipHasNonDefaultAudio(clip, track) {
  if (!clip) return false;
  if (track?.type === 'audio') return true;
  return Boolean(
    clip.audioDetached ||
    clip.muted ||
    (clip.volume ?? 1) !== 1 ||
    (clip.fadeIn ?? 0) !== 0 ||
    (clip.fadeOut ?? 0) !== 0 ||
    (clip.keyframes?.volume?.length ?? 0) > 0 ||
    track?.muted ||
    track?.solo ||
    (track?.volume ?? 1) !== 1,
  );
}
