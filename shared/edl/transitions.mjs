/**
 * Shared Phase 1D-B video/audio transition definitions, timing/overlap model,
 * validation helpers, and procedural math primitives.
 *
 * Clean-room JavaScript adaptation of procedural transition algorithms and timeline
 * boundary semantics from FilmCraft (https://github.com/storytold/filmcraft,
 * MIT OR Apache-2.0, Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 5997f09e0f45bd8b94a382194bcfebe0537d5206:
 * - crates/render/src/transitions.rs (bell, mid_mix, smoothstep, cubic easings, hash, vnoise, fbm, audio_gains)
 * - crates/render/src/transitions/{motion,lights,grunge,dissolve,wipe,legacy}.rs
 * - crates/edit/src/transitions.rs (adjacent cut bounds, single-cut ownership, overlap limits)).
 */

export const MIN_TRANSITION_DURATION = 0.1;
export const MAX_TRANSITION_DURATION = 3.0;
export const DEFAULT_TRANSITION_DURATION = 0.6;
export const TRANSITION_TOLERANCE_SEC = 1e-4;

export const TRANSITION_EASINGS = Object.freeze(['linear', 'easeIn', 'easeOut', 'easeInOut']);
export const TRANSITION_DIRECTIONS = Object.freeze(['left', 'right', 'up', 'down', 'tl', 'tr', 'bl', 'br', 'cw', 'ccw']);
export const TRANSITION_MODES = Object.freeze(['in', 'out', 'cross', 'open', 'close', 'horizontal', 'vertical']);

export const TRANSITION_CATEGORIES = Object.freeze([
  'Zoom & Velocity',
  'Flash & Light',
  'Motion & Warp',
  'Glitch & Impact',
  'Mask & Reveal',
  'Classic & Cinematic',
]);

export const TRANSITION_PARAM_BOUNDS = Object.freeze({
  intensity: [0, 100],
  zoom: [1.1, 4.0],
  blur: [0, 100],
  shake: [0, 60],
  frequency: [2, 40],
  rgbSplit: [0, 40],
  feather: [0, 100],
});

const CARDINAL_DIRS = ['left', 'right', 'up', 'down'];
const DIAG_DIRS = ['tl', 'tr', 'bl', 'br'];
const SPIN_DIRS = ['cw', 'ccw'];

/**
 * 33 distinct cinematic & gaming montage transition presets organized in 6 categories.
 * Every preset specifies only the controls genuinely affecting its shader & FFmpeg render.
 */
export const TRANSITION_PRESETS = Object.freeze([
  // --- 1. Zoom & Velocity (5) ---
  {
    id: 'smooth_zoom',
    label: 'Smooth Zoom In / Out',
    category: 'Zoom & Velocity',
    keywords: 'zoom scale velocity smooth in out',
    controls: ['easing', 'mode', 'zoom', 'blur'],
    allowedModes: ['in', 'out'],
    defaults: { duration: 0.55, easing: 'easeInOut', mode: 'in', zoom: 1.85, blur: 25 },
  },
  {
    id: 'punch_zoom',
    label: 'Punch Zoom',
    category: 'Zoom & Velocity',
    keywords: 'punch hit zoom impact pop montage',
    controls: ['easing', 'zoom', 'intensity'],
    defaults: { duration: 0.4, easing: 'easeOut', zoom: 2.25, intensity: 80 },
  },
  {
    id: 'radial_blur_zoom',
    label: 'Radial Blur Zoom',
    category: 'Zoom & Velocity',
    keywords: 'radial streak zoom blur tunnel speed',
    controls: ['easing', 'zoom', 'blur'],
    defaults: { duration: 0.55, easing: 'easeInOut', zoom: 2.05, blur: 70 },
  },
  {
    id: 'spin_zoom',
    label: 'Spin Zoom',
    category: 'Zoom & Velocity',
    keywords: 'spin rotate twist zoom gaming',
    controls: ['easing', 'direction', 'zoom', 'blur'],
    allowedDirections: SPIN_DIRS,
    defaults: { duration: 0.6, easing: 'easeInOut', direction: 'cw', zoom: 1.9, blur: 45 },
  },
  {
    id: 'warp_zoom',
    label: 'Warp Zoom',
    category: 'Zoom & Velocity',
    keywords: 'warp barrel lens distort zoom chroma',
    controls: ['easing', 'mode', 'zoom', 'intensity'],
    allowedModes: ['in', 'out'],
    defaults: { duration: 0.55, easing: 'easeInOut', mode: 'in', zoom: 2.15, intensity: 75 },
  },

  // --- 2. Flash & Light (7) ---
  {
    id: 'white_flash',
    label: 'White Flash',
    category: 'Flash & Light',
    keywords: 'flash white exposure overexpose peak',
    controls: ['easing', 'intensity', 'flashColor'],
    defaults: { duration: 0.45, easing: 'easeInOut', intensity: 72, flashColor: '#ffffff' },
  },
  {
    id: 'black_flash',
    label: 'Black Flash',
    category: 'Flash & Light',
    keywords: 'flash black dark impact blink',
    controls: ['easing', 'intensity'],
    defaults: { duration: 0.4, easing: 'easeInOut', intensity: 85 },
  },
  {
    id: 'flash_zoom',
    label: 'Flash Zoom',
    category: 'Flash & Light',
    keywords: 'flash zoom montage impact burst',
    controls: ['easing', 'zoom', 'intensity', 'flashColor'],
    defaults: { duration: 0.5, easing: 'easeInOut', zoom: 1.85, intensity: 68, flashColor: '#ffffff' },
  },
  {
    id: 'rgb_flash',
    label: 'RGB Flash',
    category: 'Flash & Light',
    keywords: 'rgb prism chromatic flash gaming',
    controls: ['easing', 'intensity', 'rgbSplit'],
    defaults: { duration: 0.45, easing: 'easeOut', intensity: 70, rgbSplit: 18 },
  },
  {
    id: 'lens_flare_sweep',
    label: 'Lens Flare Sweep',
    category: 'Flash & Light',
    keywords: 'anamorphic lens flare sweep streak optical',
    controls: ['easing', 'direction', 'intensity', 'flashColor'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.75, easing: 'easeInOut', direction: 'right', intensity: 78, flashColor: '#ffd89b' },
  },
  {
    id: 'light_leak',
    label: 'Light Leak',
    category: 'Flash & Light',
    keywords: 'warm light leak organic glow film',
    controls: ['easing', 'intensity', 'flashColor'],
    defaults: { duration: 0.75, easing: 'easeInOut', intensity: 78, flashColor: '#ff8c42' },
  },
  {
    id: 'film_burn',
    label: 'Film Burn',
    category: 'Flash & Light',
    keywords: 'film burn ember char organic flame edge',
    controls: ['easing', 'intensity', 'feather', 'flashColor'],
    defaults: { duration: 0.85, easing: 'linear', intensity: 82, feather: 45, flashColor: '#ff6a1a' },
  },

  // --- 3. Motion & Warp (5) ---
  {
    id: 'smooth_slide',
    label: 'Smooth Slide',
    category: 'Motion & Warp',
    keywords: 'slide push move smooth clean',
    controls: ['easing', 'direction', 'blur'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.55, easing: 'easeInOut', direction: 'left', blur: 20 },
  },
  {
    id: 'warp_slide',
    label: 'Warp Slide',
    category: 'Motion & Warp',
    keywords: 'warp skew stretch slide velocity blur',
    controls: ['easing', 'direction', 'intensity', 'blur'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.55, easing: 'easeInOut', direction: 'left', intensity: 75, blur: 55 },
  },
  {
    id: 'whip_pan',
    label: 'Whip Pan',
    category: 'Motion & Warp',
    keywords: 'whip pan fast smear camera blur',
    controls: ['easing', 'direction', 'blur'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.45, easing: 'linear', direction: 'left', blur: 78 },
  },
  {
    id: 'elastic_push',
    label: 'Elastic Push',
    category: 'Motion & Warp',
    keywords: 'elastic spring bounce push overshoot',
    controls: ['easing', 'direction', 'intensity'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.65, easing: 'linear', direction: 'left', intensity: 70 },
  },
  {
    id: 'smooth_spin',
    label: 'Smooth Spin',
    category: 'Motion & Warp',
    keywords: 'spin rotate turn whip swirl',
    controls: ['easing', 'direction', 'intensity', 'blur'],
    allowedDirections: SPIN_DIRS,
    defaults: { duration: 0.6, easing: 'easeInOut', direction: 'cw', intensity: 75, blur: 45 },
  },

  // --- 4. Glitch & Impact (5) ---
  {
    id: 'rgb_split',
    label: 'RGB Split',
    category: 'Glitch & Impact',
    keywords: 'chromatic aberration rgb split cyber',
    controls: ['easing', 'direction', 'rgbSplit', 'intensity'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.45, easing: 'easeInOut', direction: 'left', rgbSplit: 18, intensity: 75 },
  },
  {
    id: 'digital_glitch',
    label: 'Digital Glitch',
    category: 'Glitch & Impact',
    keywords: 'glitch tear artifact scanline digital error',
    controls: ['easing', 'intensity', 'rgbSplit'],
    defaults: { duration: 0.5, easing: 'linear', intensity: 80, rgbSplit: 16 },
  },
  {
    id: 'camera_shake',
    label: 'Camera Shake',
    category: 'Glitch & Impact',
    keywords: 'shake quake handheld tremble bump',
    controls: ['easing', 'shake', 'frequency'],
    defaults: { duration: 0.45, easing: 'easeInOut', shake: 22, frequency: 18 },
  },
  {
    id: 'shake_flash',
    label: 'Shake + Flash',
    category: 'Glitch & Impact',
    keywords: 'shake flash impact beat drop montage',
    controls: ['easing', 'shake', 'frequency', 'intensity', 'flashColor'],
    defaults: { duration: 0.5, easing: 'easeOut', shake: 24, frequency: 20, intensity: 68, flashColor: '#ffffff' },
  },
  {
    id: 'glitch_zoom',
    label: 'Glitch Zoom',
    category: 'Glitch & Impact',
    keywords: 'glitch zoom rgb jitter montage',
    controls: ['easing', 'zoom', 'intensity', 'rgbSplit'],
    defaults: { duration: 0.5, easing: 'easeInOut', zoom: 1.85, intensity: 78, rgbSplit: 18 },
  },

  // --- 5. Mask & Reveal (5) ---
  {
    id: 'directional_wipe',
    label: 'Directional Wipe',
    category: 'Mask & Reveal',
    keywords: 'wipe sweep edge geometric mask',
    controls: ['easing', 'direction', 'feather'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.6, easing: 'easeInOut', direction: 'left', feather: 12 },
  },
  {
    id: 'diagonal_mask',
    label: 'Diagonal Mask',
    category: 'Mask & Reveal',
    keywords: 'diagonal slash angle corner wipe',
    controls: ['easing', 'direction', 'feather'],
    allowedDirections: DIAG_DIRS,
    defaults: { duration: 0.6, easing: 'easeInOut', direction: 'tl', feather: 15 },
  },
  {
    id: 'circle_reveal',
    label: 'Circle Reveal',
    category: 'Mask & Reveal',
    keywords: 'circle iris spotlight reveal open close',
    controls: ['easing', 'mode', 'feather'],
    allowedModes: ['open', 'close'],
    defaults: { duration: 0.65, easing: 'easeInOut', mode: 'open', feather: 18 },
  },
  {
    id: 'split_reveal',
    label: 'Split Reveal',
    category: 'Mask & Reveal',
    keywords: 'split curtain reveal center horizontal vertical',
    controls: ['easing', 'mode', 'feather'],
    allowedModes: ['horizontal', 'vertical'],
    defaults: { duration: 0.6, easing: 'easeInOut', mode: 'horizontal', feather: 10 },
  },
  {
    id: 'soft_edge_reveal',
    label: 'Soft Edge Reveal',
    category: 'Mask & Reveal',
    keywords: 'soft feather gradient reveal blend',
    controls: ['easing', 'direction', 'feather'],
    allowedDirections: CARDINAL_DIRS,
    defaults: { duration: 0.75, easing: 'easeInOut', direction: 'left', feather: 65 },
  },

  // --- 6. Classic & Cinematic (6) ---
  {
    id: 'fade',
    label: 'Fade In / Out',
    category: 'Classic & Cinematic',
    keywords: 'fade in out cross entrance exit black white',
    controls: ['easing', 'mode', 'flashColor'],
    allowedModes: ['cross', 'in', 'out'],
    defaults: { duration: 0.6, easing: 'easeInOut', mode: 'cross', flashColor: '#000000' },
  },
  {
    id: 'cross_dissolve',
    label: 'Cross Dissolve',
    category: 'Classic & Cinematic',
    keywords: 'dissolve cross fade opacity classic',
    controls: ['easing'],
    defaults: { duration: 0.6, easing: 'linear' },
  },
  {
    id: 'dip_to_black',
    label: 'Dip to Black',
    category: 'Classic & Cinematic',
    keywords: 'dip black fade down up scene',
    controls: ['easing'],
    defaults: { duration: 0.7, easing: 'easeInOut' },
  },
  {
    id: 'dip_to_white',
    label: 'Dip to White',
    category: 'Classic & Cinematic',
    keywords: 'dip white bright flashback memory',
    controls: ['easing'],
    defaults: { duration: 0.7, easing: 'easeInOut' },
  },
  {
    id: 'film_dissolve',
    label: 'Film Dissolve',
    category: 'Classic & Cinematic',
    keywords: 'film optical gamma dissolve cinema',
    controls: ['easing', 'intensity'],
    defaults: { duration: 0.75, easing: 'easeInOut', intensity: 75 },
  },
  {
    id: 'smooth_blur',
    label: 'Smooth Blur',
    category: 'Classic & Cinematic',
    keywords: 'blur gaussian focus lens dissolve smooth',
    controls: ['easing', 'blur'],
    defaults: { duration: 0.65, easing: 'easeInOut', blur: 60 },
  },
]);

export const TRANSITION_PRESET_IDS = Object.freeze(['none', ...TRANSITION_PRESETS.map((p) => p.id)]);
export const TRANSITION_PRESET_MAP = new Map(TRANSITION_PRESETS.map((p) => [p.id, p]));

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function clampTransitionNumber(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

export function quantizeTransitionDuration(seconds, fps = 30) {
  const safeFps = Number.isFinite(fps) && fps > 0 ? fps : 30;
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  const clamped = clampTransitionNumber(seconds, MIN_TRANSITION_DURATION, MAX_TRANSITION_DURATION);
  const frames = Math.max(Math.ceil(MIN_TRANSITION_DURATION * safeFps), Math.round(clamped * safeFps));
  return Number((frames / safeFps).toFixed(6));
}

export function createDefaultTransition(type = 'none', durationOverride) {
  if (!type || type === 'none') return { type: 'none', duration: 0 };
  const preset = TRANSITION_PRESET_MAP.get(type);
  if (!preset) return { type: 'none', duration: 0 };
  const base = { type: preset.id, ...preset.defaults };
  if (Number.isFinite(durationOverride) && durationOverride > 0) {
    base.duration = clampTransitionNumber(durationOverride, MIN_TRANSITION_DURATION, MAX_TRANSITION_DURATION);
  }
  return base;
}

export function normalizeTransition(input) {
  if (!input || typeof input !== 'object' || input.type === 'none' || !input.duration) {
    return { type: 'none', duration: 0 };
  }
  const preset = TRANSITION_PRESET_MAP.get(input.type);
  if (!preset) return { type: 'none', duration: 0 };

  const out = {
    type: preset.id,
    duration: clampTransitionNumber(Number(input.duration) || DEFAULT_TRANSITION_DURATION, MIN_TRANSITION_DURATION, MAX_TRANSITION_DURATION),
  };

  for (const ctrl of preset.controls) {
    if (ctrl === 'easing') {
      out.easing = TRANSITION_EASINGS.includes(input.easing) ? input.easing : (preset.defaults.easing ?? 'easeInOut');
    } else if (ctrl === 'direction') {
      const allowed = preset.allowedDirections ?? CARDINAL_DIRS;
      out.direction = allowed.includes(input.direction) ? input.direction : (preset.defaults.direction ?? allowed[0]);
    } else if (ctrl === 'mode') {
      const allowed = preset.allowedModes ?? ['in', 'out'];
      out.mode = allowed.includes(input.mode) ? input.mode : (preset.defaults.mode ?? allowed[0]);
    } else if (ctrl === 'flashColor') {
      out.flashColor = HEX_COLOR_RE.test(input.flashColor) ? input.flashColor.toLowerCase() : (preset.defaults.flashColor ?? '#ffffff');
    } else if (Object.hasOwn(TRANSITION_PARAM_BOUNDS, ctrl)) {
      const [min, max] = TRANSITION_PARAM_BOUNDS[ctrl];
      const raw = input[ctrl];
      out[ctrl] = Number.isFinite(raw) ? clampTransitionNumber(raw, min, max) : (preset.defaults[ctrl] ?? min);
    }
  }
  return out;
}

export function transitionIsActive(tr) {
  return Boolean(tr && tr.type && tr.type !== 'none' && Number.isFinite(tr.duration) && tr.duration > 0);
}

export function isBoundaryCutTransition(tr) {
  if (!transitionIsActive(tr)) return false;
  if (tr.type === 'fade' && (tr.mode === 'in' || tr.mode === 'out')) return false;
  return true;
}

/**
 * FilmCraft easing curves (crates/render/src/transitions.rs & motion.rs).
 */
export function evaluateTransitionProgress(pRaw, easing = 'linear') {
  const t = clampTransitionNumber(pRaw, 0, 1);
  if (easing === 'easeIn') return t * t * t;
  if (easing === 'easeOut') return 1 - (1 - t) ** 3;
  if (easing === 'easeInOut') return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
  return t;
}

export function transitionBell(p) {
  const t = 4 * p * (1 - p);
  return t * t * (3 - 2 * t);
}

export function transitionSmoothstep(e0, e1, x) {
  if (e1 <= e0) return x < e0 ? 0 : 1;
  const u = clampTransitionNumber((x - e0) / (e1 - e0), 0, 1);
  return u * u * (3 - 2 * u);
}

export function whipSigmoid(p) {
  const s = (u) => 1 / (1 + Math.exp(-(u - 0.5) * 14));
  return (s(p) - s(0)) / (s(1) - s(0));
}

export function dampedSpringProgress(p, bounce = 0.7) {
  const w = (2 + 4 * bounce) * Math.PI;
  const k = 4 + 6 * (1 - bounce);
  const f = (u) => 1 - Math.exp(-k * u) * Math.cos(w * u);
  const x = clampTransitionNumber(p, 0, 1) ** 1.6;
  return f(x) + x * (1 - f(1));
}

export function parseHexRgb01(hex = '#ffffff') {
  if (!HEX_COLOR_RE.test(hex)) return [1, 1, 1];
  return [
    parseInt(hex.slice(1, 3), 16) / 255,
    parseInt(hex.slice(3, 5), 16) / 255,
    parseInt(hex.slice(5, 7), 16) / 255,
  ];
}

export function directionVector(direction = 'left') {
  if (direction === 'right') return [1, 0];
  if (direction === 'up') return [0, -1];
  if (direction === 'down') return [0, 1];
  if (direction === 'tl') return [-Math.SQRT1_2, -Math.SQRT1_2];
  if (direction === 'tr') return [Math.SQRT1_2, -Math.SQRT1_2];
  if (direction === 'bl') return [-Math.SQRT1_2, Math.SQRT1_2];
  if (direction === 'br') return [Math.SQRT1_2, Math.SQRT1_2];
  return [-1, 0];
}

/**
 * Inspects sorted video track clips and returns validated boundary transition windows,
 * standalone clip edge fades, and audio overlap zones.
 */
export function resolveVideoTrackTransitions(sortedVideoClips, fps = 30) {
  const boundaries = [];
  const standaloneFades = [];
  const minRemain = 1 / (Number.isFinite(fps) && fps > 0 ? fps : 30);

  for (let i = 0; i < sortedVideoClips.length; i++) {
    const prev = i > 0 ? sortedVideoClips[i - 1] : null;
    const prevPrev = i > 1 ? sortedVideoClips[i - 2] : null;
    const cur = sortedVideoClips[i];
    const next = i + 1 < sortedVideoClips.length ? sortedVideoClips[i + 1] : null;

    const tx = cur.transition;
    if (transitionIsActive(tx)) {
      if (!isBoundaryCutTransition(tx)) {
        standaloneFades.push({ clip: cur, edge: 'in', start: cur.start, duration: tx.duration, transition: normalizeTransition(tx) });
      } else if (prev) {
        const prevEnd = prev.start + prev.duration;
        const overlap = prevEnd - cur.start;
        if (Math.abs(overlap - tx.duration) <= TRANSITION_TOLERANCE_SEC &&
            (!prevPrev || cur.start >= prevPrev.start + prevPrev.duration - 1e-6)) {
          boundaries.push({
            id: cur.id,
            index: i,
            outgoing: prev,
            incoming: cur,
            start: cur.start,
            end: prevEnd,
            duration: tx.duration,
            transition: normalizeTransition(tx),
          });
        }
      }
    }

    if (transitionIsActive(cur.exitTransition)) {
      const exitTx = normalizeTransition(cur.exitTransition);
      const nextOverlap = next && isBoundaryCutTransition(next.transition)
        ? Math.max(0, (cur.start + cur.duration) - next.start)
        : 0;
      if (exitTx.type === 'fade' && exitTx.mode === 'out' &&
          nextOverlap <= 1e-6 && cur.duration >= exitTx.duration + minRemain - 1e-6) {
        standaloneFades.push({
          clip: cur,
          edge: 'out',
          start: cur.start + cur.duration - exitTx.duration,
          duration: exitTx.duration,
          transition: exitTx,
        });
      }
    }
  }
  return { boundaries, standaloneFades };
}

/**
 * Computes the maximum safe cut overlap duration between adjacent sorted clips[index-1] and clips[index],
 * preventing triple overlaps and preserving at least 1 visible non-transition frame per clip.
 */
export function maxSafeBoundaryDuration(sortedVideoClips, index, fps = 30) {
  if (index <= 0 || index >= sortedVideoClips.length) return 0;
  const prev = sortedVideoClips[index - 1];
  const cur = sortedVideoClips[index];
  const next = index + 1 < sortedVideoClips.length ? sortedVideoClips[index + 1] : null;
  const frameSec = 1 / (Number.isFinite(fps) && fps > 0 ? fps : 30);

  const prevInOverlap = isBoundaryCutTransition(prev.transition) ? prev.transition.duration : 0;
  const prevInFade = !prevInOverlap && transitionIsActive(prev.transition) ? prev.transition.duration : 0;
  const nextOutOverlap = next && isBoundaryCutTransition(next.transition) ? next.transition.duration : 0;
  const curOutFade = !nextOutOverlap && transitionIsActive(cur.exitTransition) ? cur.exitTransition.duration : 0;

  const availFromPrev = prev.duration - prevInOverlap - prevInFade - frameSec;
  const availFromCur = cur.duration - nextOutOverlap - curOutFade - frameSec;
  const cap = Math.min(MAX_TRANSITION_DURATION, availFromPrev, availFromCur);
  if (!Number.isFinite(cap) || cap < MIN_TRANSITION_DURATION - 1e-6) return 0;
  return Math.max(0, Math.floor(cap * (Number.isFinite(fps) && fps > 0 ? fps : 30)) / (Number.isFinite(fps) && fps > 0 ? fps : 30));
}

/**
 * Maps timeline `playhead` against a video track into either a single active clip
 * or an active cut overlap transition `(outgoing, incoming, p, boundary)`.
 */
export function evaluateVideoTrackAtTime(sortedVideoClips, playhead, fps = 30) {
  const { boundaries, standaloneFades } = resolveVideoTrackTransitions(sortedVideoClips, fps);
  for (const b of boundaries) {
    if (playhead >= b.start && playhead < b.end) {
      const p = clampTransitionNumber((playhead - b.start) / b.duration, 0, 1);
      return { kind: 'transition', boundary: b, outgoing: b.outgoing, incoming: b.incoming, p, standaloneFades };
    }
  }
  const clip = sortedVideoClips.find((c) => playhead >= c.start && playhead < c.start + c.duration) ?? null;
  if (!clip) return { kind: 'empty', standaloneFades };
  const fade = standaloneFades.find((f) => f.clip.id === clip.id && playhead >= f.start && playhead < f.start + f.duration) ?? null;
  return { kind: 'clip', clip, fade, standaloneFades };
}

/**
 * Equal-power crossfade gain multiplier during boundary overlap transitions (FilmCraft audio_gains),
 * applied to linked/source clip audio without touching detached/unrelated BGM tracks.
 */
export function resolveClipTransitionAudioWindow(edl, track, clip) {
  if (!edl || !track || !clip) return { crossfadeIn: 0, crossfadeOut: 0 };
  const videoTrack = edl.tracks?.find((t) => t.type === 'video');
  if (!videoTrack) return { crossfadeIn: 0, crossfadeOut: 0 };

  let linkedVideo = null;
  if (track.type === 'video') {
    linkedVideo = clip;
  } else if (clip.linkGroupId) {
    linkedVideo = videoTrack.items.find((vc) => vc.linkGroupId === clip.linkGroupId) ?? null;
  }
  if (!linkedVideo) return { crossfadeIn: 0, crossfadeOut: 0 };

  const sortedV = [...videoTrack.items].sort((a, b) => a.start - b.start);
  const { boundaries } = resolveVideoTrackTransitions(sortedV, edl.fps);
  let crossfadeIn = 0;
  let crossfadeOut = 0;
  for (const b of boundaries) {
    if (b.incoming.id === linkedVideo.id) crossfadeIn = Math.min(clip.duration, b.duration);
    if (b.outgoing.id === linkedVideo.id) crossfadeOut = Math.min(clip.duration, b.duration);
  }
  return { crossfadeIn, crossfadeOut };
}
