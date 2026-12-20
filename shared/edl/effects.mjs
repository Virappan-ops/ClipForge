/**
 * Shared Phase 1D-C procedural video effect catalogue, validation bounds,
 * timeline evaluation, keyframe interpolation, phase continuity and flash safety.
 *
 * Clean-room JavaScript adaptation of procedural effect algorithms and temporal/shader
 * formulas from FilmCraft (https://github.com/storytold/filmcraft,
 * MIT OR Apache-2.0, Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 301848aedade37d73e4670983d2c5a3c2a450417:
 * - crates/render/src/vfx.rs (EffectConfig, EffectParam, procedural oscillators, seed hashing)
 * - crates/render/src/vfx/blur.rs (Halo/Bloom highlight extraction, directional/radial blur)
 * - crates/render/src/vfx/lights.rs (Neon Sobel edge glow, flare/leak/film burn math)
 * - crates/render/src/vfx/temporal.rs (ring-buffer echo trail, ghosting, double exposure decay)
 * - crates/render/src/vfx/distort.rs (borderless shake, VHS/digital glitch, CRT, wave, fisheye)
 * - crates/render/src/vfx/stylize.rs (Colorize B/W duotone ramp, RGB split, vignette, scanlines)
 * - crates/render/src/gpufx.rs (multi-pass shader uniform layout & bounded kernel sizing)).
 */

import { applyEase, evaluateKeyframeTrack, KEYFRAME_EASES } from './keyframes.mjs';

export const MAX_EFFECT_TRACKS = 3;
export const MAX_EFFECTS_PER_TRACK = 24;
export const MAX_TOTAL_EFFECTS = 40;
export const MAX_ACTIVE_EFFECTS_AT_ONCE = 4;
export const MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE = 2;

export const MIN_EFFECT_DURATION = 0.1;
export const MAX_EFFECT_DURATION = 120;
export const DEFAULT_EFFECT_DURATION = 2.0;

export const MIN_ANIMATION_SPEED = 0.25;
export const MAX_ANIMATION_SPEED = 4.0;
export const MAX_SAFE_FLASH_HZ = 3.0;
export const HARD_MAX_FLASH_HZ = 8.0;

export const EFFECT_EASES = Object.freeze([...KEYFRAME_EASES]);
export const EFFECT_BLEND_MODES = Object.freeze(['normal', 'screen', 'add', 'overlay', 'multiply']);
export const EFFECT_DIRECTIONS = Object.freeze(['horizontal', 'vertical', 'diagonal', 'left', 'right', 'up', 'down']);
export const EFFECT_COLORIZE_MODES = Object.freeze(['static', 'animated']);
export const EFFECT_MIRROR_MODES = Object.freeze(['horizontal', 'vertical', 'quad']);

export const EFFECT_CATEGORIES = Object.freeze([
  'Impact & Flash',
  'Color & Stylization',
  'Blur & Dreamy',
  'Motion & Velocity',
  'Glitch & Distortion',
  'Light & Cinematic',
  'Trail & Retro',
]);

export const EFFECT_PARAM_BOUNDS = Object.freeze({
  intensity: [0, 100],
  blend: [0, 100],
  speed: [MIN_ANIMATION_SPEED, MAX_ANIMATION_SPEED],
  frequency: [0.5, 8],
  amplitude: [0, 60],
  zoom: [1.0, 2.5],
  rotation: [-45, 45],
  radius: [0, 60],
  threshold: [0, 100],
  flashIntensity: [0, 100],
  rgbOffset: [0, 40],
  distortion: [0, 100],
  grainSize: [1, 8],
  pixelSize: [2, 48],
  trailLength: [2, 6],
  decay: [0.1, 0.95],
  colorize: [0, 100],
  falloff: [0, 100],
  fadeIn: [0, 10],
  fadeOut: [0, 10],
});

export const EFFECT_KEYFRAME_PARAMS = Object.freeze([
  'intensity',
  'blend',
  'amplitude',
  'zoom',
  'rotation',
  'radius',
  'threshold',
  'flashIntensity',
  'rgbOffset',
  'distortion',
  'pixelSize',
  'colorize',
  'falloff',
]);

const BASE_DEFAULTS = Object.freeze({
  intensity: 75,
  blend: 100,
  speed: 1,
  frequency: 2.0,
  amplitude: 12,
  zoom: 1.15,
  rotation: 12,
  radius: 16,
  threshold: 55,
  flashColor: '#ffffff',
  flashIntensity: 60,
  rgbOffset: 8,
  distortion: 45,
  grainSize: 2,
  pixelSize: 12,
  trailLength: 4,
  decay: 0.65,
  colorize: 75,
  falloff: 35,
  direction: 'horizontal',
  tintMode: 'animated',
  mirrorMode: 'horizontal',
  blendMode: 'normal',
  fadeIn: 0.15,
  fadeOut: 0.15,
  easeIn: 'easeOut',
  easeOut: 'easeIn',
});

/**
 * 45 procedural effects across 7 categories.
 * `animated`: true exposes `speed` (0.25x-4x) and time-driven progression; static effects omit `speed`.
 * `expensive`: counts toward MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE (multi-pass bloom/blur or temporal history).
 * `temporal`: requires frame history ring-buffer in preview and frame-mix filters in FFmpeg.
 */
export const EFFECT_PRESETS = Object.freeze([
  // --- 1. Impact & Flash (6) ---
  {
    id: 'vibration_flash',
    label: 'Vibration Flash',
    category: 'Impact & Flash',
    flagship: true,
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'vibration flash shake gaming montage impact rgb smear flagship',
    controls: ['intensity', 'blend', 'speed', 'amplitude', 'frequency', 'flashIntensity', 'flashColor', 'rgbOffset', 'radius', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, speed: 1.0, amplitude: 18, frequency: 2.5, flashIntensity: 70, flashColor: '#ffffff', rgbOffset: 7, radius: 18, falloff: 20, fadeIn: 0.12, fadeOut: 0.2 },
  },
  {
    id: 'impact_flash',
    label: 'Impact Flash',
    category: 'Impact & Flash',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'impact flash hit white punch decay',
    controls: ['intensity', 'blend', 'speed', 'flashIntensity', 'flashColor', 'zoom', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, speed: 1.0, flashIntensity: 75, flashColor: '#ffffff', zoom: 1.18, fadeIn: 0.05, fadeOut: 0.35 },
  },
  {
    id: 'strobe_flash',
    label: 'Strobe Flash',
    category: 'Impact & Flash',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'strobe flash pulse rhythmic exposure warning',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'flashIntensity', 'flashColor', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 70, blend: 100, speed: 1.0, frequency: 2.4, flashIntensity: 60, flashColor: '#ffffff', fadeIn: 0.1, fadeOut: 0.1 },
  },
  {
    id: 'rgb_flash',
    label: 'RGB Flash',
    category: 'Impact & Flash',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'rgb flash chromatic color burst split',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'flashIntensity', 'rgbOffset', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.0, frequency: 2.2, flashIntensity: 65, rgbOffset: 14, fadeIn: 0.1, fadeOut: 0.2 },
  },
  {
    id: 'beat_pulse',
    label: 'Beat Pulse (Manual Tempo)',
    category: 'Impact & Flash',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'beat pulse rhythm tempo zoom flash manual frequency',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'zoom', 'flashIntensity', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.0, frequency: 2.0, zoom: 1.16, flashIntensity: 45, fadeIn: 0.1, fadeOut: 0.2 },
  },
  {
    id: 'electric_flash',
    label: 'Electric Flash',
    category: 'Impact & Flash',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'electric lightning cyan flash spark arc shake',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'amplitude', 'flashIntensity', 'flashColor', 'rgbOffset', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, speed: 1.2, frequency: 2.8, amplitude: 10, flashIntensity: 68, flashColor: '#7be3ff', rgbOffset: 9, fadeIn: 0.08, fadeOut: 0.2 },
  },

  // --- 2. Color & Stylization (6) ---
  {
    id: 'colorize_bw',
    label: 'Colorize B/W',
    category: 'Color & Stylization',
    flagship: true,
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'colorize bw black white monochrome tint reveal flagship',
    controls: ['intensity', 'blend', 'tintMode', 'speed', 'colorize', 'flashColor', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 90, blend: 100, tintMode: 'animated', speed: 1.0, colorize: 80, flashColor: '#4da6ff', fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'rgb_split',
    label: 'RGB Split',
    category: 'Color & Stylization',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'rgb split chromatic prism horizontal offset',
    controls: ['intensity', 'blend', 'rgbOffset', 'direction', 'fadeIn', 'fadeOut'],
    allowedDirections: ['horizontal', 'vertical', 'diagonal'],
    defaults: { intensity: 80, blend: 100, rgbOffset: 14, direction: 'horizontal', fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'chromatic_aberration',
    label: 'Chromatic Aberration',
    category: 'Color & Stylization',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'chromatic aberration lens radial color fringe',
    controls: ['intensity', 'blend', 'rgbOffset', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 100, rgbOffset: 12, falloff: 45, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'color_cycle',
    label: 'Color Cycle',
    category: 'Color & Stylization',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'color cycle hue rainbow shift psychedelic',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, speed: 1.0, frequency: 1.0, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'negative_flash',
    label: 'Negative Flash',
    category: 'Color & Stylization',
    animated: true,
    isFlash: true,
    expensive: false,
    temporal: false,
    keywords: 'negative invert flash pulse dark flash',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, speed: 1.0, frequency: 2.0, fadeIn: 0.08, fadeOut: 0.15 },
  },
  {
    id: 'posterize',
    label: 'Posterize',
    category: 'Color & Stylization',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'posterize comic toon flat color bands',
    controls: ['intensity', 'blend', 'distortion', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, distortion: 55, fadeIn: 0.15, fadeOut: 0.15 },
  },

  // --- 3. Blur & Dreamy (7) ---
  {
    id: 'halo_blur',
    label: 'Halo Blur',
    category: 'Blur & Dreamy',
    flagship: true,
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'halo blur bloom highlight glow dreamy detail flagship',
    controls: ['intensity', 'blend', 'radius', 'threshold', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, radius: 22, threshold: 52, falloff: 45, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'motion_blur',
    label: 'Motion Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'motion blur directional speed smear streak',
    controls: ['intensity', 'blend', 'radius', 'direction', 'fadeIn', 'fadeOut'],
    allowedDirections: ['horizontal', 'vertical', 'diagonal'],
    defaults: { intensity: 78, blend: 100, radius: 20, direction: 'horizontal', fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'radial_blur',
    label: 'Radial Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'radial blur zoom center focus tunnel',
    controls: ['intensity', 'blend', 'radius', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, radius: 18, falloff: 40, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'gaussian_blur',
    label: 'Gaussian Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'gaussian blur smooth out of focus defocus',
    controls: ['intensity', 'blend', 'radius', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 100, radius: 16, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'dreamy_blur',
    label: 'Dreamy Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'dreamy orton soft glow pastel romantic',
    controls: ['intensity', 'blend', 'radius', 'threshold', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 90, radius: 20, threshold: 40, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'directional_blur',
    label: 'Directional Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'directional blur swipe streak angle',
    controls: ['intensity', 'blend', 'radius', 'rotation', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 100, radius: 22, rotation: 30, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'lens_blur',
    label: 'Lens Blur',
    category: 'Blur & Dreamy',
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'lens blur bokeh highlights optical depth',
    controls: ['intensity', 'blend', 'radius', 'threshold', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, radius: 18, threshold: 65, fadeIn: 0.2, fadeOut: 0.2 },
  },

  // --- 4. Motion & Velocity (6) ---
  {
    id: 'camera_shake',
    label: 'Camera Shake',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'camera shake handheld jitter tremor motion',
    controls: ['intensity', 'blend', 'speed', 'amplitude', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 100, speed: 1.0, amplitude: 14, frequency: 4.0, fadeIn: 0.15, fadeOut: 0.2 },
  },
  {
    id: 'earthquake',
    label: 'Earthquake',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'earthquake heavy rumble slam shake impact',
    controls: ['intensity', 'blend', 'speed', 'amplitude', 'frequency', 'rotation', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 88, blend: 100, speed: 1.2, amplitude: 24, frequency: 5.0, rotation: 4, fadeIn: 0.1, fadeOut: 0.25 },
  },
  {
    id: 'pulse_zoom',
    label: 'Pulse Zoom',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'pulse zoom beat scale velocity pump',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'zoom', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.0, frequency: 2.0, zoom: 1.22, fadeIn: 0.15, fadeOut: 0.2 },
  },
  {
    id: 'swing',
    label: 'Swing',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'swing pendulum tilt rock sway motion',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'rotation', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 100, speed: 1.0, frequency: 1.5, rotation: 8, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'bounce',
    label: 'Bounce',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'bounce hop vertical jump elasticity',
    controls: ['intensity', 'blend', 'speed', 'amplitude', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.0, amplitude: 20, frequency: 2.5, fadeIn: 0.1, fadeOut: 0.2 },
  },
  {
    id: 'wobble',
    label: 'Wobble',
    category: 'Motion & Velocity',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'wobble jelly warp skew flex',
    controls: ['intensity', 'blend', 'speed', 'amplitude', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 100, speed: 1.0, amplitude: 16, frequency: 2.2, fadeIn: 0.15, fadeOut: 0.2 },
  },

  // --- 5. Glitch & Distortion (7) ---
  {
    id: 'digital_glitch',
    label: 'Digital Glitch',
    category: 'Glitch & Distortion',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'digital glitch slice artifact tear cyber',
    controls: ['intensity', 'blend', 'speed', 'distortion', 'rgbOffset', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, speed: 1.2, distortion: 55, rgbOffset: 14, frequency: 3.5, fadeIn: 0.08, fadeOut: 0.15 },
  },
  {
    id: 'vhs_glitch',
    label: 'VHS Glitch',
    category: 'Glitch & Distortion',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'vhs glitch analog tape tracking static',
    controls: ['intensity', 'blend', 'speed', 'distortion', 'rgbOffset', 'grainSize', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.0, distortion: 45, rgbOffset: 10, grainSize: 2, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'wave_distortion',
    label: 'Wave Distortion',
    category: 'Glitch & Distortion',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'wave distortion ripple water heat shimmer',
    controls: ['intensity', 'blend', 'speed', 'distortion', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 100, speed: 1.0, distortion: 45, frequency: 2.5, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'fisheye',
    label: 'Fisheye',
    category: 'Glitch & Distortion',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'fisheye barrel wide angle lens warp',
    controls: ['intensity', 'blend', 'distortion', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 85, blend: 100, distortion: 60, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'pixelate',
    label: 'Pixelate',
    category: 'Glitch & Distortion',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'pixelate mosaic censor 8bit blocks',
    controls: ['intensity', 'blend', 'pixelSize', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 90, blend: 100, pixelSize: 18, fadeIn: 0.1, fadeOut: 0.1 },
  },
  {
    id: 'signal_interference',
    label: 'Signal Interference',
    category: 'Glitch & Distortion',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'signal interference rf noise tv tear distortion',
    controls: ['intensity', 'blend', 'speed', 'distortion', 'frequency', 'rgbOffset', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 80, blend: 100, speed: 1.2, distortion: 50, frequency: 4.0, rgbOffset: 8, fadeIn: 0.1, fadeOut: 0.15 },
  },
  {
    id: 'mirror',
    label: 'Mirror',
    category: 'Glitch & Distortion',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'mirror kaleidoscope flip symmetry split',
    controls: ['intensity', 'blend', 'mirrorMode', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 100, blend: 100, mirrorMode: 'horizontal', fadeIn: 0.1, fadeOut: 0.1 },
  },

  // --- 6. Light & Cinematic (7) ---
  {
    id: 'neon_glow',
    label: 'Neon Glow',
    category: 'Light & Cinematic',
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'neon glow edge cyber rim light bloom',
    controls: ['intensity', 'blend', 'radius', 'threshold', 'flashColor', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, radius: 14, threshold: 45, flashColor: '#00e5ff', fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'bloom',
    label: 'Bloom',
    category: 'Light & Cinematic',
    animated: false,
    isFlash: false,
    expensive: true,
    temporal: false,
    keywords: 'bloom glow hdr highlights cinematic light',
    controls: ['intensity', 'blend', 'radius', 'threshold', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 100, radius: 20, threshold: 60, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'lens_flare',
    label: 'Lens Flare',
    category: 'Light & Cinematic',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'lens flare anamorphic sun glint streak',
    controls: ['intensity', 'blend', 'speed', 'flashColor', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 75, blend: 90, speed: 1.0, flashColor: '#ffd18c', falloff: 40, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'light_leak',
    label: 'Light Leak',
    category: 'Light & Cinematic',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'light leak warm analog glow wash',
    controls: ['intensity', 'blend', 'speed', 'flashColor', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 72, blend: 90, speed: 0.9, flashColor: '#ff7b3b', falloff: 35, fadeIn: 0.3, fadeOut: 0.3 },
  },
  {
    id: 'film_burn',
    label: 'Film Burn',
    category: 'Light & Cinematic',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'film burn ember exposure warm bloom',
    controls: ['intensity', 'blend', 'speed', 'flashColor', 'threshold', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 95, speed: 1.0, flashColor: '#ff5e1a', threshold: 45, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'film_grain',
    label: 'Film Grain',
    category: 'Light & Cinematic',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'film grain cinema 35mm texture noise',
    controls: ['intensity', 'blend', 'speed', 'grainSize', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 55, blend: 100, speed: 1.0, grainSize: 2, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'cinematic_flicker',
    label: 'Cinematic Flicker',
    category: 'Light & Cinematic',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'cinematic flicker projector subtle breathing analog',
    controls: ['intensity', 'blend', 'speed', 'frequency', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 45, blend: 100, speed: 1.0, frequency: 2.2, fadeIn: 0.2, fadeOut: 0.2 },
  },

  // --- 7. Trail & Retro (6) ---
  {
    id: 'echo_trail',
    label: 'Echo Trail',
    category: 'Trail & Retro',
    animated: true,
    isFlash: false,
    expensive: true,
    temporal: true,
    keywords: 'echo trail afterimage temporal frame decay',
    controls: ['intensity', 'blend', 'trailLength', 'decay', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, trailLength: 5, decay: 0.7, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'ghosting',
    label: 'Ghosting',
    category: 'Trail & Retro',
    animated: true,
    isFlash: false,
    expensive: true,
    temporal: true,
    keywords: 'ghosting motion smear trailing double shadow',
    controls: ['intensity', 'blend', 'trailLength', 'decay', 'amplitude', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 78, blend: 95, trailLength: 4, decay: 0.62, amplitude: 14, fadeIn: 0.2, fadeOut: 0.2 },
  },
  {
    id: 'double_exposure',
    label: 'Double Exposure',
    category: 'Trail & Retro',
    animated: true,
    isFlash: false,
    expensive: true,
    temporal: true,
    keywords: 'double exposure delayed phantom zoom blend',
    controls: ['intensity', 'blend', 'trailLength', 'decay', 'zoom', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 72, blend: 90, trailLength: 5, decay: 0.72, zoom: 1.12, fadeIn: 0.25, fadeOut: 0.25 },
  },
  {
    id: 'retro_crt',
    label: 'Retro CRT',
    category: 'Trail & Retro',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'retro crt monitor arcade phosphor vignette scanline',
    controls: ['intensity', 'blend', 'pixelSize', 'rgbOffset', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, pixelSize: 6, rgbOffset: 5, falloff: 45, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'scanlines',
    label: 'Scanlines',
    category: 'Trail & Retro',
    animated: false,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'scanlines broadcast lines raster tv overlay',
    controls: ['intensity', 'blend', 'pixelSize', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 70, blend: 100, pixelSize: 6, fadeIn: 0.15, fadeOut: 0.15 },
  },
  {
    id: 'old_film',
    label: 'Old Film',
    category: 'Trail & Retro',
    animated: true,
    isFlash: false,
    expensive: false,
    temporal: false,
    keywords: 'old film vintage sepia scratches dust vignette',
    controls: ['intensity', 'blend', 'speed', 'grainSize', 'falloff', 'fadeIn', 'fadeOut'],
    defaults: { intensity: 82, blend: 100, speed: 1.0, grainSize: 3, falloff: 55, fadeIn: 0.2, fadeOut: 0.2 },
  },
]);

export const EFFECT_PRESET_IDS = Object.freeze(EFFECT_PRESETS.map(p => p.id));
export const EFFECT_PRESET_MAP = new Map(EFFECT_PRESETS.map(p => [p.id, p]));

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function isFlashEffect(type) {
  return Boolean(EFFECT_PRESET_MAP.get(type)?.isFlash);
}

export function isExpensiveEffect(type) {
  return Boolean(EFFECT_PRESET_MAP.get(type)?.expensive);
}

export function isTemporalEffect(type) {
  return Boolean(EFFECT_PRESET_MAP.get(type)?.temporal);
}

export function defaultEffectParams(type) {
  const preset = EFFECT_PRESET_MAP.get(type);
  if (!preset) return { ...BASE_DEFAULTS };
  return { ...BASE_DEFAULTS, ...preset.defaults };
}

export function createEffectItem(type, { id, start = 0, duration = DEFAULT_EFFECT_DURATION, phaseOffset = 0 } = {}) {
  const preset = EFFECT_PRESET_MAP.get(type);
  if (!preset) return null;
  const defaults = preset.defaults;
  const dur = clamp(Number.isFinite(duration) ? duration : DEFAULT_EFFECT_DURATION, MIN_EFFECT_DURATION, MAX_EFFECT_DURATION);
  const params = {};
  for (const key of preset.controls) {
    if (defaults[key] !== undefined) params[key] = defaults[key];
    else if (BASE_DEFAULTS[key] !== undefined) params[key] = BASE_DEFAULTS[key];
  }
  // Ensure fadeIn + fadeOut <= dur
  const rawIn = Number.isFinite(params.fadeIn) ? params.fadeIn : 0.15;
  const rawOut = Number.isFinite(params.fadeOut) ? params.fadeOut : 0.15;
  if (rawIn + rawOut > dur) {
    const scale = dur / Math.max(1e-6, rawIn + rawOut);
    params.fadeIn = Number((rawIn * scale * 0.5).toFixed(3));
    params.fadeOut = Number((rawOut * scale * 0.5).toFixed(3));
  }
  return {
    id: id || ('fx_' + type + '_' + Math.random().toString(36).slice(2, 8)),
    type,
    start: Math.max(0, Number.isFinite(start) ? start : 0),
    duration: dur,
    enabled: true,
    phaseOffset: Math.max(0, Number.isFinite(phaseOffset) ? phaseOffset : 0),
    params,
  };
}

export function sanitizeEffectParams(type, input) {
  const preset = EFFECT_PRESET_MAP.get(type);
  if (!preset) return { error: 'Unsupported video effect preset.' };
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const defaults = defaultEffectParams(type);
  const clean = {};

  for (const [key, [min, max]] of Object.entries(EFFECT_PARAM_BOUNDS)) {
    const val = raw[key] !== undefined ? raw[key] : defaults[key];
    if (raw[key] !== undefined) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
        return { error: `Effect parameter ${key} must be between ${min} and ${max}.` };
      }
    }
    if (preset.controls.includes(key) || key === 'intensity' || key === 'blend' || key === 'fadeIn' || key === 'fadeOut') {
      clean[key] = clamp(Number.isFinite(val) ? val : defaults[key], min, max);
    }
  }
  if (!preset.animated) {
    delete clean.speed;
  }
  if (raw.flashColor !== undefined || preset.controls.includes('flashColor')) {
    const c = raw.flashColor ?? defaults.flashColor;
    if (typeof c !== 'string' || !HEX_COLOR_RE.test(c)) {
      return { error: 'Effect color must be a #RRGGBB hex string.' };
    }
    clean.flashColor = c.toLowerCase();
  }
  if (raw.direction !== undefined || preset.controls.includes('direction')) {
    const d = raw.direction ?? defaults.direction;
    const allowed = preset.allowedDirections ?? EFFECT_DIRECTIONS;
    if (!allowed.includes(d)) return { error: 'Invalid effect direction.' };
    clean.direction = d;
  }
  if (raw.tintMode !== undefined || preset.controls.includes('tintMode')) {
    const m = raw.tintMode ?? defaults.tintMode;
    if (!EFFECT_COLORIZE_MODES.includes(m)) return { error: 'Invalid colorize mode.' };
    clean.tintMode = m;
  }
  if (raw.mirrorMode !== undefined || preset.controls.includes('mirrorMode')) {
    const m = raw.mirrorMode ?? defaults.mirrorMode;
    if (!EFFECT_MIRROR_MODES.includes(m)) return { error: 'Invalid mirror mode.' };
    clean.mirrorMode = m;
  }
  if (raw.blendMode !== undefined) {
    if (!EFFECT_BLEND_MODES.includes(raw.blendMode)) return { error: 'Invalid blend mode.' };
    clean.blendMode = raw.blendMode;
  }
  if (raw.easeIn !== undefined) {
    if (!EFFECT_EASES.includes(raw.easeIn)) return { error: 'Invalid entrance easing.' };
    clean.easeIn = raw.easeIn;
  }
  if (raw.easeOut !== undefined) {
    if (!EFFECT_EASES.includes(raw.easeOut)) return { error: 'Invalid exit easing.' };
    clean.easeOut = raw.easeOut;
  }
  return clean;
}

/**
 * Deterministic entrance/exit envelope in [0, 1] over [0, item.duration].
 */
export function computeEffectEnvelope(item, localTime) {
  const dur = Math.max(0.001, item.duration || 0);
  const t = clamp(localTime, 0, dur);
  const params = item.params ?? {};
  const fadeIn = Math.max(0, Math.min(dur, params.fadeIn ?? 0.15));
  const fadeOut = Math.max(0, Math.min(dur - fadeIn, params.fadeOut ?? 0.15));
  let env = 1;
  if (fadeIn > 1e-4 && t < fadeIn) {
    env *= applyEase(t / fadeIn, params.easeIn || 'easeOut');
  }
  if (fadeOut > 1e-4 && t > dur - fadeOut) {
    env *= applyEase((dur - t) / fadeOut, params.easeOut || 'easeIn');
  }
  return clamp(env, 0, 1);
}

/**
 * Compute continuous phase time combining item.phaseOffset (from split) + localTime scaled by animation speed.
 */
export function computeEffectPhaseTime(item, localTime) {
  const preset = EFFECT_PRESET_MAP.get(item.type);
  if (!preset?.animated) return 0;
  const speed = clamp(item.params?.speed ?? 1, MIN_ANIMATION_SPEED, MAX_ANIMATION_SPEED);
  const phaseOffset = Math.max(0, item.phaseOffset ?? 0);
  return (phaseOffset + Math.max(0, localTime)) * speed;
}

/**
 * Evaluate effective flash pulse frequency (Hz) combining base frequency and animation speed.
 */
export function evaluateEffectiveFlashHz(item, evaluatedParams) {
  if (!isFlashEffect(item.type)) return 0;
  const preset = EFFECT_PRESET_MAP.get(item.type);
  if (!preset?.animated) return 0;
  const speed = clamp(evaluatedParams?.speed ?? item.params?.speed ?? 1, MIN_ANIMATION_SPEED, MAX_ANIMATION_SPEED);
  const freq = Math.max(0, evaluatedParams?.frequency ?? item.params?.frequency ?? 2.0);
  return Math.min(HARD_MAX_FLASH_HZ, freq * speed);
}

/**
 * Resolve effective parameters at clip-local output time `localTime`, applying keyframes, envelope,
 * intensity/blend scaling, and flash-safety caps. Shared contract between WebGL2 preview and FFmpeg export.
 */
export function evaluateEffectAtTime(item, localTime) {
  if (!item || item.enabled === false) return null;
  const preset = EFFECT_PRESET_MAP.get(item.type);
  if (!preset) return null;
  const defaults = defaultEffectParams(item.type);
  const base = { ...defaults, ...(item.params ?? {}) };
  const kfs = item.keyframes ?? {};
  const evaluated = { ...base };

  for (const key of EFFECT_KEYFRAME_PARAMS) {
    if (Array.isArray(kfs[key]) && kfs[key].length > 0) {
      const val = evaluateKeyframeTrack(kfs[key], localTime, base[key] ?? defaults[key]);
      const bounds = EFFECT_PARAM_BOUNDS[key];
      evaluated[key] = bounds ? clamp(val, bounds[0], bounds[1]) : val;
    }
  }

  const envelope = computeEffectEnvelope(item, localTime);
  const intensityFrac = clamp((evaluated.intensity ?? 0) / 100, 0, 1);
  const blendFrac = clamp((evaluated.blend ?? 100) / 100, 0, 1);
  const strength = clamp(intensityFrac * blendFrac * envelope, 0, 1);
  const phaseTime = computeEffectPhaseTime(item, localTime);
  const effectiveFlashHz = evaluateEffectiveFlashHz(item, evaluated);
  const cappedFlashHz = Math.min(MAX_SAFE_FLASH_HZ, effectiveFlashHz);

  return {
    type: item.type,
    preset,
    strength,
    envelope,
    intensityFrac,
    blendFrac,
    phaseTime,
    effectiveFlashHz,
    cappedFlashHz,
    params: evaluated,
  };
}

/**
 * Deterministic composition sort order for simultaneous active effect tracks:
 * lower track index first, then earlier start, then lexicographic ID.
 */
export function collectSortedEffects(edl) {
  const tracks = Array.isArray(edl?.tracks) ? edl.tracks : [];
  const entries = [];
  let trackIndex = 0;
  for (const track of tracks) {
    if (track?.type !== 'effect') continue;
    for (const item of track.items ?? []) {
      entries.push({ trackIndex, trackId: track.id, item });
    }
    trackIndex++;
  }
  entries.sort((a, b) =>
    a.trackIndex - b.trackIndex ||
    a.item.start - b.item.start ||
    (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  return entries;
}

/**
 * Verify global and simultaneous effect stack bounds at all effect boundary events.
 */
export function validateEffectStackBounds(edl) {
  const tracks = (edl?.tracks ?? []).filter(t => t?.type === 'effect');
  if (tracks.length > MAX_EFFECT_TRACKS) {
    return `Maximum ${MAX_EFFECT_TRACKS} effect tracks supported.`;
  }
  let total = 0;
  const allActive = [];
  for (const track of tracks) {
    if ((track.items?.length ?? 0) > MAX_EFFECTS_PER_TRACK) {
      return `Maximum ${MAX_EFFECTS_PER_TRACK} effects per effect track.`;
    }
    total += track.items?.length ?? 0;
    const sorted = [...(track.items ?? [])].sort((a, b) => a.start - b.start);
    for (let i = 0; i < sorted.length; i++) {
      if (i > 0 && sorted[i].start < sorted[i - 1].start + sorted[i - 1].duration - 1e-6) {
        return 'Effects on the same effect track cannot overlap.';
      }
      if (sorted[i].enabled !== false) allActive.push(sorted[i]);
    }
  }
  if (total > MAX_TOTAL_EFFECTS) {
    return `Maximum ${MAX_TOTAL_EFFECTS} total effects per timeline.`;
  }
  // Sweep boundary intervals to enforce simultaneous active effect caps.
  const points = new Set();
  for (const fx of allActive) {
    points.add(fx.start);
    points.add(fx.start + fx.duration);
  }
  const sortedPts = [...points].sort((a, b) => a - b);
  for (let i = 0; i < sortedPts.length - 1; i++) {
    const mid = (sortedPts[i] + sortedPts[i + 1]) / 2;
    if (sortedPts[i + 1] - sortedPts[i] <= 1e-6) continue;
    let activeCount = 0;
    let expensiveCount = 0;
    for (const fx of allActive) {
      if (mid >= fx.start && mid <= fx.start + fx.duration) {
        activeCount++;
        if (isExpensiveEffect(fx.type)) expensiveCount++;
      }
    }
    if (activeCount > MAX_ACTIVE_EFFECTS_AT_ONCE) {
      return `At most ${MAX_ACTIVE_EFFECTS_AT_ONCE} effects may overlap at once.`;
    }
    if (expensiveCount > MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE) {
      return `At most ${MAX_ACTIVE_EXPENSIVE_EFFECTS_AT_ONCE} blur/bloom/trail effects may overlap at once.`;
    }
  }
  return null;
}

export function hexToRgbNorm(hex = '#ffffff') {
  const clean = HEX_COLOR_RE.test(hex) ? hex : '#ffffff';
  return [
    parseInt(clean.slice(1, 3), 16) / 255,
    parseInt(clean.slice(3, 5), 16) / 255,
    parseInt(clean.slice(5, 7), 16) / 255,
  ];
}
