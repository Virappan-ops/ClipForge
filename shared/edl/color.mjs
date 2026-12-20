/**
 * Shared non-destructive color grading definitions, preset library, pixel color math,
 * and FFmpeg LUT/filter parameter helpers for Editor preview and export.
 *
 * Clean-room JavaScript adaptation of color science concepts and look presets from
 * FilmCraft (https://github.com/storytold/filmcraft, MIT OR Apache-2.0,
 * Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 8a88f5472f02d365dba664c569a45f097b02187f:
 * - crates/render/src/effects.rs (lift_scale luma floor 0.02, linear WB/exposure, highlights/shadows, smoothstep contrast, vibrance)
 * - crates/render/src/lumetri_presets.rs & crates/render/src/gpufx.rs (look profiles & creative grading curves)).
 */

export const COLOR_MANUAL_FIELDS = Object.freeze([
  'exposure',
  'brightness',
  'contrast',
  'saturation',
  'temperature',
  'tint',
  'highlights',
  'shadows',
  'sharpen',
  'vibrance',
  'vignette',
]);

export const COLOR_PARAM_BOUNDS = Object.freeze({
  intensity: [0, 100],
  exposure: [-3, 3],
  brightness: [-100, 100],
  contrast: [-100, 100],
  saturation: [-100, 100],
  temperature: [-100, 100],
  tint: [-100, 100],
  highlights: [-100, 100],
  shadows: [-100, 100],
  sharpen: [0, 100],
  vibrance: [-100, 100],
  vignette: [-100, 100],
});

export const DEFAULT_COLOR_GRADE = Object.freeze({
  preset: 'none',
  intensity: 100,
  exposure: 0,
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  highlights: 0,
  shadows: 0,
  sharpen: 0,
  vibrance: 0,
  vignette: 0,
});

/**
 * 12 curated CapCut-style / FilmCraft-inspired creative presets + Original ('none').
 * Each preset defines manual-compatible grading deltas plus optional film look curves
 * (splitShadow, splitHighlight, faded, monochrome, curveS) scaled by preset intensity.
 */
export const COLOR_FILTER_PRESETS = Object.freeze([
  {
    id: 'none',
    label: 'Original',
    group: 'Neutral',
    params: {},
    look: { monochrome: 0, faded: 0, curveS: 0, splitShadow: [0.5, 0.5, 0.5], splitHighlight: [0.5, 0.5, 0.5] },
  },
  {
    id: 'cinematic',
    label: 'Cinematic',
    group: 'Film',
    params: {
      contrast: 22,
      saturation: -8,
      temperature: -8,
      tint: -4,
      highlights: -14,
      shadows: 10,
      vibrance: 14,
      vignette: 22,
      sharpen: 8,
    },
    look: {
      monochrome: 0,
      faded: 0.08,
      curveS: 0.22,
      splitShadow: [0.36, 0.52, 0.62],
      splitHighlight: [0.64, 0.54, 0.41],
    },
  },
  {
    id: 'warm',
    label: 'Warm',
    group: 'Tone',
    params: {
      exposure: 0.12,
      contrast: 8,
      saturation: 10,
      temperature: 34,
      tint: 8,
      shadows: 12,
      vibrance: 18,
    },
    look: {
      monochrome: 0,
      faded: 0,
      curveS: 0.08,
      splitShadow: [0.55, 0.49, 0.44],
      splitHighlight: [0.65, 0.54, 0.39],
    },
  },
  {
    id: 'cool',
    label: 'Cool',
    group: 'Tone',
    params: {
      contrast: 12,
      saturation: -4,
      temperature: -36,
      tint: -6,
      highlights: 8,
      shadows: 6,
      vibrance: 10,
    },
    look: {
      monochrome: 0,
      faded: 0,
      curveS: 0.1,
      splitShadow: [0.38, 0.49, 0.64],
      splitHighlight: [0.46, 0.52, 0.6],
    },
  },
  {
    id: 'vintage',
    label: 'Vintage',
    group: 'Film',
    params: {
      contrast: -12,
      saturation: -22,
      temperature: 22,
      tint: 10,
      highlights: -18,
      shadows: 24,
      vignette: 28,
    },
    look: {
      monochrome: 0,
      faded: 0.42,
      curveS: -0.08,
      splitShadow: [0.46, 0.53, 0.49],
      splitHighlight: [0.66, 0.56, 0.38],
    },
  },
  {
    id: 'black_and_white',
    label: 'Black & White',
    group: 'Mono',
    params: {
      contrast: 28,
      highlights: 12,
      shadows: -10,
      sharpen: 12,
      vignette: 16,
    },
    look: {
      monochrome: 1,
      faded: 0.04,
      curveS: 0.3,
      splitShadow: [0.5, 0.5, 0.5],
      splitHighlight: [0.5, 0.5, 0.5],
    },
  },
  {
    id: 'gaming_vibrant',
    label: 'Gaming Vibrant',
    group: 'Gaming',
    params: {
      exposure: 0.14,
      contrast: 26,
      saturation: 26,
      highlights: 8,
      shadows: 18,
      sharpen: 24,
      vibrance: 36,
    },
    look: {
      monochrome: 0,
      faded: 0,
      curveS: 0.25,
      splitShadow: [0.45, 0.51, 0.56],
      splitHighlight: [0.56, 0.53, 0.46],
    },
  },
  {
    id: 'moody',
    label: 'Moody',
    group: 'Film',
    params: {
      exposure: -0.25,
      contrast: 20,
      saturation: -18,
      temperature: -14,
      tint: -4,
      highlights: -26,
      shadows: -18,
      vignette: 34,
    },
    look: {
      monochrome: 0,
      faded: 0.14,
      curveS: 0.18,
      splitShadow: [0.35, 0.47, 0.58],
      splitHighlight: [0.52, 0.5, 0.46],
    },
  },
  {
    id: 'high_contrast',
    label: 'High Contrast',
    group: 'Crisp',
    params: {
      contrast: 48,
      saturation: 6,
      highlights: 20,
      shadows: -24,
      sharpen: 18,
      vibrance: 12,
    },
    look: {
      monochrome: 0,
      faded: 0,
      curveS: 0.42,
      splitShadow: [0.47, 0.49, 0.53],
      splitHighlight: [0.54, 0.52, 0.48],
    },
  },
  {
    id: 'golden_hour',
    label: 'Golden Hour',
    group: 'Warm',
    params: {
      exposure: 0.22,
      brightness: 8,
      contrast: 10,
      saturation: 16,
      temperature: 44,
      tint: 16,
      highlights: 16,
      shadows: 18,
      vibrance: 22,
    },
    look: {
      monochrome: 0,
      faded: 0.05,
      curveS: 0.12,
      splitShadow: [0.56, 0.46, 0.4],
      splitHighlight: [0.7, 0.56, 0.34],
    },
  },
  {
    id: 'retro',
    label: 'Retro',
    group: 'Film',
    params: {
      contrast: -8,
      saturation: -12,
      temperature: 16,
      tint: -12,
      highlights: -14,
      shadows: 20,
      vibrance: 12,
      vignette: 24,
    },
    look: {
      monochrome: 0,
      faded: 0.34,
      curveS: 0.04,
      splitShadow: [0.38, 0.58, 0.54],
      splitHighlight: [0.68, 0.52, 0.4],
    },
  },
  {
    id: 'soft',
    label: 'Soft',
    group: 'Portrait',
    params: {
      exposure: 0.1,
      brightness: 14,
      contrast: -20,
      saturation: -10,
      temperature: 8,
      tint: 6,
      highlights: -20,
      shadows: 26,
      vibrance: 10,
    },
    look: {
      monochrome: 0,
      faded: 0.22,
      curveS: -0.14,
      splitShadow: [0.52, 0.5, 0.52],
      splitHighlight: [0.58, 0.54, 0.5],
    },
  },
  {
    id: 'teal_and_orange',
    label: 'Teal & Orange',
    group: 'Cinema',
    params: {
      contrast: 24,
      saturation: 10,
      temperature: 12,
      tint: -6,
      highlights: -8,
      shadows: 8,
      sharpen: 10,
      vibrance: 24,
      vignette: 18,
    },
    look: {
      monochrome: 0,
      faded: 0,
      curveS: 0.26,
      splitShadow: [0.28, 0.56, 0.68],
      splitHighlight: [0.74, 0.52, 0.32],
    },
  },
]);

export const COLOR_PRESET_IDS = Object.freeze(COLOR_FILTER_PRESETS.map((p) => p.id));
export const COLOR_PRESET_MAP = new Map(COLOR_FILTER_PRESETS.map((p) => [p.id, p]));

const LIFT_LUMA_FLOOR = 0.02;

export function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function normalizeClipColor(input) {
  if (!input || typeof input !== 'object') return { ...DEFAULT_COLOR_GRADE };
  const preset = typeof input.preset === 'string' && COLOR_PRESET_MAP.has(input.preset)
    ? input.preset
    : 'none';
  const normalized = { preset };
  for (const [key, [min, max]] of Object.entries(COLOR_PARAM_BOUNDS)) {
    const raw = input[key];
    const fallback = DEFAULT_COLOR_GRADE[key];
    normalized[key] = Number.isFinite(raw) ? clampNumber(raw, min, max) : fallback;
  }
  return normalized;
}

export function resolveEffectiveColorGrade(input) {
  const c = normalizeClipColor(input);
  const presetDef = COLOR_PRESET_MAP.get(c.preset) ?? COLOR_FILTER_PRESETS[0];
  const weight = c.preset === 'none' ? 0 : c.intensity / 100;
  const resolved = {
    preset: c.preset,
    intensity: c.intensity,
    monochrome: clampNumber((presetDef.look?.monochrome ?? 0) * weight, 0, 1),
    faded: clampNumber((presetDef.look?.faded ?? 0) * weight, 0, 1),
    curveS: clampNumber((presetDef.look?.curveS ?? 0) * weight, -1, 1),
    splitShadow: (presetDef.look?.splitShadow ?? [0.5, 0.5, 0.5]).map(
      (v) => 0.5 + (v - 0.5) * weight,
    ),
    splitHighlight: (presetDef.look?.splitHighlight ?? [0.5, 0.5, 0.5]).map(
      (v) => 0.5 + (v - 0.5) * weight,
    ),
  };
  for (const field of COLOR_MANUAL_FIELDS) {
    const [min, max] = COLOR_PARAM_BOUNDS[field];
    const pVal = (presetDef.params?.[field] ?? 0) * weight;
    const mVal = c[field];
    resolved[field] = clampNumber(pVal + mVal, min, max);
  }
  return resolved;
}

export function hasNonZeroPointColor(resolved) {
  if (!resolved) return false;
  if (
    Math.abs(resolved.exposure) > 1e-6 ||
    Math.abs(resolved.brightness) > 1e-6 ||
    Math.abs(resolved.contrast) > 1e-6 ||
    Math.abs(resolved.saturation) > 1e-6 ||
    Math.abs(resolved.temperature) > 1e-6 ||
    Math.abs(resolved.tint) > 1e-6 ||
    Math.abs(resolved.highlights) > 1e-6 ||
    Math.abs(resolved.shadows) > 1e-6 ||
    Math.abs(resolved.vibrance) > 1e-6 ||
    Math.abs(resolved.monochrome ?? 0) > 1e-6 ||
    Math.abs(resolved.faded ?? 0) > 1e-6 ||
    Math.abs(resolved.curveS ?? 0) > 1e-6
  ) {
    return true;
  }
  const hasSplit = (arr) => Array.isArray(arr) && arr.some((v) => Math.abs(v - 0.5) > 1e-6);
  return hasSplit(resolved.splitShadow) || hasSplit(resolved.splitHighlight);
}

export function clipHasColorGrading(clipOrColor) {
  const color = clipOrColor && Object.hasOwn(clipOrColor, 'color') ? clipOrColor.color : clipOrColor;
  if (!color || typeof color !== 'object') return false;
  const resolved = resolveEffectiveColorGrade(color);
  return (
    hasNonZeroPointColor(resolved) ||
    Math.abs(resolved.sharpen) > 1e-6 ||
    Math.abs(resolved.vignette) > 1e-6
  );
}

export function srgbToLinear(c) {
  const x = clampNumber(c, 0, 1);
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}

export function linearToSrgb(c) {
  const x = Math.max(0, c);
  const out = x <= 0.0031308 ? x * 12.92 : 1.055 * (x ** (1 / 2.4)) - 0.055;
  return clampNumber(out, 0, 1);
}

function luma709(r, g, b) {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * Adapted from FilmCraft `crates/render/src/effects.rs` (`lift_scale`).
 * Caps multiplicative ratio to limit near-black chroma noise amplification.
 */
function liftScale(l, nl) {
  const k = l > 1e-5
    ? Math.min(nl / l, 1 + Math.max(nl - l, 0) / LIFT_LUMA_FLOOR)
    : 1;
  return [k, nl - Math.max(l, 0) * k];
}

function smoothstepContrast(q, contrastNorm) {
  const k = clampNumber(1 + contrastNorm, 0, 2);
  if (Math.abs(k - 1) <= 1e-6) return q;
  if (k >= 1) {
    const x = clampNumber(q, 0, 1);
    const s = x * x * (3 - 2 * x);
    return x + (s - x) * (k - 1);
  }
  return clampNumber(0.5 + (q - 0.5) * k, 0, 1);
}

/**
 * Evaluates all point color operations (WB, Exposure, Highlights/Shadows,
 * Brightness, Contrast, Creative Looks/Split Tone/Mono, Vibrance, Saturation)
 * on a single SDR pixel [r, g, b] in [0, 1].
 */
export function gradePixelSdr(rIn, gIn, bIn, resolved) {
  let r = clampNumber(rIn, 0, 1);
  let g = clampNumber(gIn, 0, 1);
  let b = clampNumber(bIn, 0, 1);

  if (!hasNonZeroPointColor(resolved)) return [r, g, b];

  // 1. Linear-light Exposure + White Balance (Temperature & Tint)
  const expStops = resolved.exposure ?? 0;
  const temp = (resolved.temperature ?? 0) / 100;
  const tint = (resolved.tint ?? 0) / 100;
  if (Math.abs(expStops) > 1e-6 || Math.abs(temp) > 1e-6 || Math.abs(tint) > 1e-6) {
    const expGain = 2 ** expStops;
    const gainR = clampNumber(1 + 0.35 * temp + 0.08 * tint, 0.5, 1.5) * expGain;
    const gainG = clampNumber(1 - 0.30 * tint, 0.5, 1.5) * expGain;
    const gainB = clampNumber(1 - 0.35 * temp + 0.08 * tint, 0.5, 1.5) * expGain;
    r = linearToSrgb(srgbToLinear(r) * gainR);
    g = linearToSrgb(srgbToLinear(g) * gainG);
    b = linearToSrgb(srgbToLinear(b) * gainB);
  }

  // 2. Perceptual Brightness (soft midtone/black lift, distinct from EV stops)
  const bright = (resolved.brightness ?? 0) / 100;
  if (Math.abs(bright) > 1e-6) {
    const lift = bright * 0.28;
    const applyBright = (ch) => (
      lift >= 0
        ? clampNumber(ch + lift * (1 - 0.35 * ch), 0, 1)
        : clampNumber(ch + lift * (0.65 + 0.35 * ch), 0, 1)
    );
    r = applyBright(r);
    g = applyBright(g);
    b = applyBright(b);
  }

  // 3. Luma-weighted Highlights & Shadows with FilmCraft anti-speck lift_scale
  const hl = (resolved.highlights ?? 0) / 100;
  const sh = (resolved.shadows ?? 0) / 100;
  if (Math.abs(hl) > 1e-6 || Math.abs(sh) > 1e-6) {
    const l = clampNumber(luma709(r, g, b), 0, 1);
    const ws = (1 - l) ** 3;
    const whl = l ** 3;
    const nl = Math.max(0, l + sh * 0.35 * ws + hl * 0.35 * whl);
    const [k, add] = liftScale(l, nl);
    r = clampNumber(r * k + add, 0, 1);
    g = clampNumber(g * k + add, 0, 1);
    b = clampNumber(b * k + add, 0, 1);
  }

  // 4. Smoothstep Contrast + Preset Look S-Curve
  const cNorm = clampNumber((resolved.contrast ?? 0) / 100 + (resolved.curveS ?? 0) * 0.45, -1, 1);
  if (Math.abs(cNorm) > 1e-6) {
    r = smoothstepContrast(r, cNorm);
    g = smoothstepContrast(g, cNorm);
    b = smoothstepContrast(b, cNorm);
  }

  // 5. Film Look Faded Matte Floor & Split Tone
  const faded = resolved.faded ?? 0;
  if (faded > 1e-6) {
    const floor = 0.12 * faded;
    const scale = 1 - 0.25 * faded;
    r = clampNumber(r * scale + floor, 0, 1);
    g = clampNumber(g * scale + floor, 0, 1);
    b = clampNumber(b * scale + floor, 0, 1);
  }

  const ss = resolved.splitShadow;
  const shSplit = resolved.splitHighlight;
  if (
    (ss && ss.some((v) => Math.abs(v - 0.5) > 1e-6)) ||
    (shSplit && shSplit.some((v) => Math.abs(v - 0.5) > 1e-6))
  ) {
    const l2 = clampNumber(luma709(r, g, b), 0, 1);
    const wSh = 1 - l2;
    const wHl = l2;
    r = clampNumber(r + (ss[0] - 0.5) * 0.3 * wSh + (shSplit[0] - 0.5) * 0.3 * wHl, 0, 1);
    g = clampNumber(g + (ss[1] - 0.5) * 0.3 * wSh + (shSplit[1] - 0.5) * 0.3 * wHl, 0, 1);
    b = clampNumber(b + (ss[2] - 0.5) * 0.3 * wSh + (shSplit[2] - 0.5) * 0.3 * wHl, 0, 1);
  }

  // 6. Monochrome Look Blend + Vibrance + Uniform Saturation
  const sat = 1 + (resolved.saturation ?? 0) / 100;
  const vib = (resolved.vibrance ?? 0) / 100;
  const mono = resolved.monochrome ?? 0;
  if (Math.abs(sat - 1) > 1e-6 || Math.abs(vib) > 1e-6 || mono > 1e-6) {
    const l3 = clampNumber(luma709(r, g, b), 0, 1);
    const curSat = clampNumber(Math.max(r, g, b) - Math.min(r, g, b), 0, 1);
    const vibWeight = 1 - curSat;
    const chromaGain = Math.max(0, sat + vib * vibWeight * 0.9);
    r = clampNumber(l3 + (r - l3) * chromaGain, 0, 1);
    g = clampNumber(l3 + (g - l3) * chromaGain, 0, 1);
    b = clampNumber(l3 + (b - l3) * chromaGain, 0, 1);
    if (mono > 1e-6) {
      const lum = clampNumber(luma709(r, g, b), 0, 1);
      r = r + (lum - r) * mono;
      g = g + (lum - g) * mono;
      b = b + (lum - b) * mono;
    }
  }

  return [r, g, b];
}

/**
 * Computes radial vignette multiplier aligned with FFmpeg `vf_vignette`:
 * positive vignette (0..100) darkens corners via cos(angle * d)^4;
 * negative vignette (-100..0) brightens corners via inv(cos(angle * d)^4).
 */
export function resolveVignetteParams(vignetteValue) {
  const v = clampNumber(Number(vignetteValue) || 0, -100, 100);
  if (Math.abs(v) <= 1e-6) return null;
  const norm = Math.abs(v) / 100;
  const angle = Number((0.18 + 0.85 * norm).toFixed(6));
  const mode = v > 0 ? 'forward' : 'backward';
  return { angle, mode, strength: v / 100 };
}

export function resolveSharpenAmount(sharpenValue) {
  const s = clampNumber(Number(sharpenValue) || 0, 0, 100);
  if (s <= 1e-6) return 0;
  return Number(((s / 100) * 1.8).toFixed(4));
}

/**
 * Generates an Adobe/Resolve-standard 3D .cube LUT consumed by FFmpeg `lut3d=file=...:interp=tetrahedral`.
 * Loop order matches FFmpeg `parse_cube`: Red fastest (inner), Green middle, Blue slowest (outer).
 */
export function generateCubeLutText(resolved, size = 33) {
  const lines = [
    'TITLE "ClipForge Color Grade"',
    `LUT_3D_SIZE ${size}`,
    'DOMAIN_MIN 0.0 0.0 0.0',
    'DOMAIN_MAX 1.0 1.0 1.0',
  ];
  const maxIdx = size - 1;
  for (let bi = 0; bi < size; bi++) {
    const b = bi / maxIdx;
    for (let gi = 0; gi < size; gi++) {
      const g = gi / maxIdx;
      for (let ri = 0; ri < size; ri++) {
        const r = ri / maxIdx;
        const [ro, go, bo] = gradePixelSdr(r, g, b, resolved);
        lines.push(`${ro.toFixed(6)} ${go.toFixed(6)} ${bo.toFixed(6)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

/**
 * Applies full resolved color grade (including point grade + spatial vignette)
 * onto an RGBA Uint8ClampedArray / Uint8Array buffer for thumbnail swatches & tests.
 */
export function applyGradeToRgbaBuffer(srcRgba, width, height, colorInput) {
  const resolved = resolveEffectiveColorGrade(colorInput);
  const out = new Uint8ClampedArray(srcRgba.length);
  const vig = resolveVignetteParams(resolved.vignette);
  const halfW = width / 2;
  const halfH = height / 2;
  const maxR = Math.hypot(halfW, halfH) || 1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      let [r, g, b] = gradePixelSdr(
        srcRgba[idx] / 255,
        srcRgba[idx + 1] / 255,
        srcRgba[idx + 2] / 255,
        resolved,
      );
      if (vig) {
        const d = Math.hypot(x + 0.5 - halfW, y + 0.5 - halfH) / maxR;
        const c = Math.cos(Math.min(1.56, vig.angle * d));
        const atten = c * c * c * c;
        if (vig.mode === 'forward') {
          r *= atten;
          g *= atten;
          b *= atten;
        } else {
          const inv = 1 / Math.max(0.2, atten);
          r = clampNumber(r * inv, 0, 1);
          g = clampNumber(g * inv, 0, 1);
          b = clampNumber(b * inv, 0, 1);
        }
      }
      out[idx] = Math.round(r * 255);
      out[idx + 1] = Math.round(g * 255);
      out[idx + 2] = Math.round(b * 255);
      out[idx + 3] = srcRgba[idx + 3];
    }
  }
  return out;
}
