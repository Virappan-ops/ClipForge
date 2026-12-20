/**
 * Multi-pass WebGL2 procedural video effect compositor and 2D preset thumbnails.
 *
 * Clean-room GLSL & Canvas adaptation of FilmCraft GPU VFX shaders
 * (https://github.com/storytold/filmcraft, MIT OR Apache-2.0,
 * Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 301848aedade37d73e4670983d2c5a3c2a450417:
 * crates/render/src/gpufx.rs, crates/render/src/vfx/{blur,lights,temporal,distort,stylize}.rs).
 */
import {
  EFFECT_PRESETS,
  evaluateEffectAtTime,
  hexToRgbNorm,
} from '../../../../shared/edl/effects.mjs';
import { COLOR_VERTEX_SHADER } from './colorPreview.js';

export const MAX_TEMPORAL_HISTORY = 6;

export const EFFECT_TYPE_INDEX = Object.freeze(
  Object.fromEntries(EFFECT_PRESETS.map((p, idx) => [p.id, idx])),
);

const BLEND_MODE_INDEX = Object.freeze({
  normal: 0,
  screen: 1,
  add: 2,
  overlay: 3,
  multiply: 4,
});

const DIR_INDEX = Object.freeze({
  horizontal: 0,
  vertical: 1,
  diagonal: 2,
  left: 0,
  right: 0,
  up: 1,
  down: 1,
});

const MIRROR_INDEX = Object.freeze({
  horizontal: 0,
  vertical: 1,
  quad: 2,
});

// Highlight / Sobel Edge Extraction Pass -> scratchBlurTex
const PREP_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform int uPrepMode; // 0 = highlight extract, 1 = Sobel edge extract, 2 = Orton bright extract
uniform float uThreshold;
uniform vec3 uTint;

void main() {
  if (uPrepMode == 1) {
    vec2 t = uTexelSize;
    float tl = dot(texture(uTex, vUv + vec2(-t.x, -t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float tc = dot(texture(uTex, vUv + vec2( 0.0, -t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float tr = dot(texture(uTex, vUv + vec2( t.x, -t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float ml = dot(texture(uTex, vUv + vec2(-t.x,  0.0)).rgb, vec3(0.299, 0.587, 0.114));
    float mr = dot(texture(uTex, vUv + vec2( t.x,  0.0)).rgb, vec3(0.299, 0.587, 0.114));
    float bl = dot(texture(uTex, vUv + vec2(-t.x,  t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float bc = dot(texture(uTex, vUv + vec2( 0.0,  t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float br = dot(texture(uTex, vUv + vec2( t.x,  t.y)).rgb, vec3(0.299, 0.587, 0.114));
    float gx = -tl - 2.0 * ml - bl + tr + 2.0 * mr + br;
    float gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
    float edge = smoothstep(max(0.05, uThreshold * 0.6), min(0.95, uThreshold + 0.25), length(vec2(gx, gy)));
    fragColor = vec4(edge * uTint * 1.4, 1.0);
    return;
  }
  vec3 c = texture(uTex, vUv).rgb;
  if (uPrepMode == 2) {
    vec3 boosted = clamp(c * 1.18 + vec3(0.05), 0.0, 1.0);
    fragColor = vec4(boosted, 1.0);
    return;
  }
  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float mask = smoothstep(clamp(uThreshold, 0.05, 0.92), 1.0, luma);
  fragColor = vec4(c * mask * 1.35, 1.0);
}
`;

// Separable 9-tap Gaussian Blur Pass
const BLUR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uDirPx; // texelSize * vec2(radius, 0) or vec2(0, radius)

void main() {
  vec4 acc = texture(uTex, vUv) * 0.227027;
  acc += texture(uTex, clamp(vUv + uDirPx * 0.35, 0.0, 1.0)) * 0.1945946;
  acc += texture(uTex, clamp(vUv - uDirPx * 0.35, 0.0, 1.0)) * 0.1945946;
  acc += texture(uTex, clamp(vUv + uDirPx * 0.7,  0.0, 1.0)) * 0.1216216;
  acc += texture(uTex, clamp(vUv - uDirPx * 0.7,  0.0, 1.0)) * 0.1216216;
  acc += texture(uTex, clamp(vUv + uDirPx * 1.1,  0.0, 1.0)) * 0.054054;
  acc += texture(uTex, clamp(vUv - uDirPx * 1.1,  0.0, 1.0)) * 0.054054;
  acc += texture(uTex, clamp(vUv + uDirPx * 1.5,  0.0, 1.0)) * 0.016216;
  acc += texture(uTex, clamp(vUv - uDirPx * 1.5,  0.0, 1.0)) * 0.016216;
  fragColor = vec4(acc.rgb, 1.0);
}
`;

// Main procedural + multi-pass + temporal effect compositor shader
const MAIN_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBase;
uniform sampler2D uBlurTex;
uniform sampler2D uHist0;
uniform sampler2D uHist1;
uniform sampler2D uHist2;
uniform sampler2D uHist3;
uniform sampler2D uHist4;
uniform int uHistCount;

uniform vec2 uResolution;
uniform int uFxType;
uniform int uBlendMode;
uniform float uStrength;
uniform float uPhaseTime;
uniform float uLocalTime;
uniform float uDuration;
uniform float uSpeed;
uniform float uFreq;
uniform float uAmp;
uniform float uZoom;
uniform float uRotDeg;
uniform float uRadius;
uniform float uThreshold;
uniform float uFlashInten;
uniform vec3 uFlashCol;
uniform float uRgbOff;
uniform float uDistort;
uniform float uGrainSize;
uniform float uPixelSize;
uniform int uTrailLen;
uniform float uDecay;
uniform float uColorize;
uniform float uFalloff;
uniform int uDirMode;
uniform int uTintAnimated;
uniform int uMirrorMode;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 hueShift(vec3 col, float angleRad) {
  const vec3 k = vec3(0.57735);
  float c = cos(angleRad);
  float s = sin(angleRad);
  return col * c + cross(k, col) * s + k * dot(k, col) * (1.0 - c);
}

vec3 sampleClamped(sampler2D t, vec2 uv) {
  return texture(t, clamp(uv, vec2(0.0), vec2(1.0))).rgb;
}

vec3 applyBlend(vec3 base, vec3 fx, float str, int mode) {
  vec3 res = fx;
  if (mode == 1) res = 1.0 - (1.0 - base) * (1.0 - fx);
  else if (mode == 2) res = min(vec3(1.0), base + fx);
  else if (mode == 3) res = mix(2.0 * base * fx, 1.0 - 2.0 * (1.0 - base) * (1.0 - fx), step(0.5, base));
  else if (mode == 4) res = base * fx;
  return clamp(mix(base, res, clamp(str, 0.0, 1.0)), 0.0, 1.0);
}

vec3 sampleHist(int idx, vec2 uv) {
  if (idx == 0) return sampleClamped(uHist0, uv);
  if (idx == 1) return sampleClamped(uHist1, uv);
  if (idx == 2) return sampleClamped(uHist2, uv);
  if (idx == 3) return sampleClamped(uHist3, uv);
  return sampleClamped(uHist4, uv);
}

void main() {
  vec3 base = texture(uBase, vUv).rgb;
  if (uStrength <= 0.0005) {
    fragColor = vec4(base, 1.0);
    return;
  }

  vec2 texel = 1.0 / max(vec2(1.0), uResolution);
  vec2 uv = vUv;
  vec3 outCol = base;
  float ph = uPhaseTime;
  float minRes = max(64.0, min(uResolution.x, uResolution.y));

  // --- 0..5: Impact & Flash ---
  if (uFxType == 0) {
    // Flagship: vibration_flash (borderless shake + smear + RGB split + flash pulse)
    float overscan = 1.0 + (2.4 * uAmp) / minRes;
    vec2 center = (uv - 0.5) / overscan + 0.5;
    vec2 shake = vec2(
      uAmp * sin(6.28318 * uFreq * ph),
      uAmp * 0.75 * cos(8.4823 * uFreq * ph + 0.6)
    ) * texel;
    vec2 suv = clamp(center + shake, vec2(0.0), vec2(1.0));
    float smearStep = max(0.0, uRadius * 0.35) * texel.x;
    vec3 smearCol = (
      sampleClamped(uBase, suv - vec2(smearStep, 0.0)) +
      sampleClamped(uBase, suv) +
      sampleClamped(uBase, suv + vec2(smearStep, 0.0))
    ) / 3.0;
    float rgbDx = uRgbOff * texel.x;
    float r = sampleClamped(uBase, suv + vec2(rgbDx, 0.0)).r;
    float b = sampleClamped(uBase, suv - vec2(rgbDx, 0.0)).b;
    outCol = vec3(mix(smearCol.r, r, 0.65), smearCol.g, mix(smearCol.b, b, 0.65));
    float pulse = pow(max(0.0, sin(3.14159 * uFreq * ph)), 3.0) * (uFlashInten / 100.0) * 0.75;
    outCol = mix(outCol, uFlashCol, clamp(pulse, 0.0, 0.9));
  } else if (uFxType == 1) {
    // impact_flash
    float env = exp(-5.0 * uLocalTime / max(0.1, uDuration));
    float z = 1.0 + (uZoom - 1.0) * env;
    vec2 zuv = (uv - 0.5) / z + 0.5;
    float flash = clamp((uFlashInten / 100.0) * 0.85 * exp(-6.0 * uLocalTime / max(0.1, uDuration)), 0.0, 0.92);
    outCol = mix(sampleClamped(uBase, zuv), uFlashCol, flash);
  } else if (uFxType == 2) {
    // strobe_flash
    float pulse = pow(max(0.0, sin(3.14159 * uFreq * ph)), 4.0) * (uFlashInten / 100.0) * 0.72;
    outCol = mix(base, uFlashCol, clamp(pulse, 0.0, 0.88));
  } else if (uFxType == 3) {
    // rgb_flash
    float pulse = pow(max(0.0, sin(3.14159 * uFreq * ph)), 3.0);
    vec2 d = vec2(uRgbOff * texel.x, uRgbOff * 0.5 * texel.y);
    vec3 split = vec3(sampleClamped(uBase, uv + vec2(d.x, 0.0)).r, sampleClamped(uBase, uv + vec2(0.0, d.y)).g, sampleClamped(uBase, uv - vec2(d.x, 0.0)).b);
    outCol = mix(split, vec3(1.0, 0.92, 0.98), clamp(pulse * (uFlashInten / 100.0) * 0.65, 0.0, 0.85));
  } else if (uFxType == 4) {
    // beat_pulse
    float pulse = pow(max(0.0, sin(3.14159 * uFreq * ph)), 3.0);
    float z = 1.0 + (uZoom - 1.0) * pulse;
    vec3 zoomed = sampleClamped(uBase, (uv - 0.5) / z + 0.5);
    outCol = mix(zoomed, vec3(1.0), clamp(pulse * (uFlashInten / 100.0) * 0.45, 0.0, 0.65));
  } else if (uFxType == 5) {
    // electric_flash
    float overscan = 1.0 + (2.4 * uAmp) / minRes;
    vec2 suv = (uv - 0.5) / overscan + 0.5 + vec2(uAmp * sin(18.0 * ph) * texel.x, 0.0);
    float dx = uRgbOff * texel.x;
    vec3 col = vec3(sampleClamped(uBase, suv - vec2(dx, 0.0)).r, sampleClamped(uBase, suv).g, sampleClamped(uBase, suv + vec2(dx, 0.0)).b);
    float pulse = pow(max(0.0, cos(3.14159 * uFreq * ph)), 4.0) * (uFlashInten / 100.0) * 0.8;
    outCol = mix(col, uFlashCol, clamp(pulse, 0.0, 0.9));
  }
  // --- 6..11: Color & Stylization ---
  else if (uFxType == 6) {
    // Flagship: colorize_bw (static or animated monochrome/tint blend)
    float luma = dot(base, vec3(0.2126, 0.7152, 0.0722));
    float tAmt = clamp(uColorize / 100.0, 0.0, 1.0);
    vec3 bw = vec3(luma);
    vec3 tinted = luma * (0.35 + 0.95 * uFlashCol);
    vec3 duotone = mix(bw, tinted, tAmt);
    float animMix = uTintAnimated == 1 ? (0.45 * (0.5 + 0.5 * sin(3.14159 * ph))) : 0.0;
    outCol = clamp(mix(duotone, base, animMix), 0.0, 1.0);
  } else if (uFxType == 7) {
    // rgb_split
    vec2 off = uDirMode == 1 ? vec2(0.0, uRgbOff * texel.y)
      : (uDirMode == 2 ? vec2(uRgbOff * texel.x, uRgbOff * texel.y) : vec2(uRgbOff * texel.x, 0.0));
    outCol = vec3(sampleClamped(uBase, uv + off).r, base.g, sampleClamped(uBase, uv - off).b);
  } else if (uFxType == 8) {
    // chromatic_aberration
    vec2 d = uv - 0.5;
    float distSq = dot(d, d) / 0.5;
    float k = 0.002 * uRgbOff * (0.35 + uFalloff / 100.0) * distSq;
    outCol = vec3(sampleClamped(uBase, 0.5 + d * (1.0 + k)).r, base.g, sampleClamped(uBase, 0.5 + d * (1.0 - k)).b);
  } else if (uFxType == 9) {
    // color_cycle
    outCol = clamp(hueShift(base, 6.28318 * max(0.25, uFreq) * ph), 0.0, 1.0);
  } else if (uFxType == 10) {
    // negative_flash
    float pulse = pow(max(0.0, sin(3.14159 * uFreq * ph)), 5.0);
    outCol = mix(base, 1.0 - base, pulse);
  } else if (uFxType == 11) {
    // posterize
    float levels = max(2.0, floor(10.0 - (uDistort / 100.0) * 7.5 + 0.5));
    outCol = floor(base * (levels - 1.0) + 0.5) / (levels - 1.0);
  }
  // --- 12..18: Blur & Dreamy ---
  else if (uFxType == 12) {
    // Flagship: halo_blur (screen bloom from uBlurTex + radial center detail preservation)
    vec3 glow = texture(uBlurTex, uv).rgb;
    float fallFrac = max(0.15, uFalloff / 100.0);
    float radDist = length((uv - 0.5) * 2.0);
    float mask = clamp((radDist - 0.25 * (1.0 - fallFrac)) / (0.55 + 0.35 * fallFrac), 0.35, 1.0);
    outCol = 1.0 - (1.0 - base) * (1.0 - clamp(glow * mask * 0.9, 0.0, 1.0));
  } else if (uFxType == 13 || uFxType == 17) {
    // motion_blur / directional_blur
    float ang = uFxType == 17 ? radians(uRotDeg) : (uDirMode == 1 ? 1.5708 : (uDirMode == 2 ? 0.7854 : 0.0));
    vec2 dir = vec2(cos(ang), sin(ang)) * uRadius * 0.8 * texel;
    vec3 sum = vec3(0.0);
    for (int i = -4; i <= 4; i++) {
      sum += sampleClamped(uBase, uv + dir * (float(i) / 4.0));
    }
    outCol = sum / 9.0;
  } else if (uFxType == 14) {
    // radial_blur
    vec2 d = uv - 0.5;
    float weight = clamp(0.25 + 0.75 * (uFalloff / 100.0) * length(d * 2.0), 0.0, 1.0);
    float k = clamp((uRadius / 60.0) * 0.08 * weight, 0.0, 0.14);
    vec3 sum = vec3(0.0);
    for (int i = 0; i < 6; i++) {
      sum += sampleClamped(uBase, 0.5 + d * (1.0 - k * (float(i) / 5.0)));
    }
    outCol = sum / 6.0;
  } else if (uFxType == 15) {
    // gaussian_blur
    outCol = texture(uBlurTex, uv).rgb;
  } else if (uFxType == 16) {
    // dreamy_blur (Orton bloom)
    vec3 orton = texture(uBlurTex, uv).rgb;
    outCol = 1.0 - (1.0 - base) * (1.0 - orton * 0.68);
  } else if (uFxType == 18) {
    // lens_blur
    vec3 blur = texture(uBlurTex, uv).rgb;
    vec3 hi = clamp((blur - 0.08) * (1.05 + (uThreshold / 100.0) * 0.25), 0.0, 1.0);
    outCol = max(blur, mix(blur, hi, 0.55));
  }
  // --- 19..24: Motion & Velocity ---
  else if (uFxType == 19) {
    // camera_shake
    float overscan = 1.0 + (2.4 * uAmp) / minRes;
    vec2 shake = vec2(
      uAmp * (0.65 * sin(6.28318 * uFreq * ph) + 0.35 * cos(14.137 * uFreq * ph)),
      uAmp * (0.65 * cos(7.5398 * uFreq * ph) + 0.35 * sin(11.309 * uFreq * ph))
    ) * texel;
    outCol = sampleClamped(uBase, (uv - 0.5) / overscan + 0.5 + shake);
  } else if (uFxType == 20) {
    // earthquake
    float rad = radians(uRotDeg) * sin(12.566 * uFreq * ph);
    float overscan = (1.0 + abs(sin(radians(uRotDeg))) * 1.4) * (1.0 + (2.4 * uAmp) / minRes);
    vec2 p = (uv - 0.5) / overscan;
    float c = cos(rad), s = sin(rad);
    vec2 rp = vec2(p.x * c - p.y * s, p.x * s + p.y * c) + 0.5;
    vec2 shake = vec2(uAmp * sin(6.28318 * uFreq * ph), uAmp * cos(9.4248 * uFreq * ph)) * texel;
    outCol = sampleClamped(uBase, rp + shake);
  } else if (uFxType == 21) {
    // pulse_zoom
    float z = 1.0 + (uZoom - 1.0) * pow(sin(3.14159 * uFreq * ph), 2.0);
    outCol = sampleClamped(uBase, (uv - 0.5) / z + 0.5);
  } else if (uFxType == 22) {
    // swing
    float rad = radians(abs(uRotDeg)) * sin(6.28318 * uFreq * ph);
    float overscan = max(1.06, 1.0 + abs(sin(radians(abs(uRotDeg)))) * 1.6);
    vec2 p = (uv - 0.5) / overscan;
    float c = cos(rad), s = sin(rad);
    outCol = sampleClamped(uBase, vec2(p.x * c - p.y * s, p.x * s + p.y * c) + 0.5);
  } else if (uFxType == 23) {
    // bounce
    float overscan = 1.0 + (2.4 * uAmp) / minRes;
    float dy = -uAmp * abs(sin(3.14159 * uFreq * ph)) * texel.y;
    outCol = sampleClamped(uBase, (uv - 0.5) / overscan + 0.5 + vec2(0.0, dy));
  } else if (uFxType == 24) {
    // wobble
    float yPx = uv.y * uResolution.y;
    float xPx = uv.x * uResolution.x;
    vec2 duv = vec2(
      uAmp * sin(yPx / 26.0 + 6.28318 * uFreq * ph),
      0.5 * uAmp * cos(xPx / 32.0 + 4.7124 * uFreq * ph)
    ) * texel;
    outCol = sampleClamped(uBase, uv + duv);
  }
  // --- 25..31: Glitch & Distortion ---
  else if (uFxType == 25) {
    // digital_glitch
    float stepT = floor(ph * max(1.0, uFreq) * 4.0);
    float band = floor((uv.y * uResolution.y) / 24.0);
    float h = abs(sin(band * 12.9898 + stepT * 78.233));
    float act = step(1.0 - 0.35 * (uDistort / 100.0), h);
    float tear = act * sin(band * 45.1 + stepT * 19.7) * max(8.0, uDistort * 0.7) * texel.x;
    float rgb = act * uRgbOff * texel.x;
    outCol = vec3(sampleClamped(uBase, uv + vec2(tear + rgb, 0.0)).r, sampleClamped(uBase, uv + vec2(tear, 0.0)).g, sampleClamped(uBase, uv + vec2(tear - rgb, 0.0)).b);
  } else if (uFxType == 26) {
    // vhs_glitch
    float barY = fract(ph * 0.35);
    float inBar = exp(-pow((uv.y - barY) / 0.04, 2.0));
    float tear = inBar * (uDistort / 100.0) * 36.0 * sin(uv.y * 120.0 + ph * 24.0) * texel.x;
    float off = uRgbOff * 0.5 * texel.x;
    vec3 col = vec3(sampleClamped(uBase, uv + vec2(tear + off, 0.0)).r, sampleClamped(uBase, uv + vec2(tear, 0.0)).g, sampleClamped(uBase, uv + vec2(tear - off, 0.0)).b);
    float n = (hash12(floor(vUv * uResolution) + vec2(ph * 31.0)) - 0.5) * 0.08;
    outCol = clamp(col + n, 0.0, 1.0);
  } else if (uFxType == 27) {
    // wave_distortion
    float amp = max(3.0, uDistort * 0.45);
    vec2 duv = vec2(amp * sin(uv.y * uResolution.y / 22.0 + 6.28318 * uFreq * ph), 0.6 * amp * cos(uv.x * uResolution.x / 28.0 + 4.7124 * uFreq * ph)) * texel;
    outCol = sampleClamped(uBase, uv + duv);
  } else if (uFxType == 28) {
    // fisheye
    vec2 d = uv - 0.5;
    float r2 = dot(d, d);
    float k = 1.0 - (0.12 + 0.36 * (uDistort / 100.0)) * r2 * 2.0;
    outCol = sampleClamped(uBase, 0.5 + d * k);
  } else if (uFxType == 29) {
    // pixelate
    vec2 stepUv = max(vec2(2.0), vec2(uPixelSize)) * texel;
    outCol = sampleClamped(uBase, (floor(uv / stepUv) + 0.5) * stepUv);
  } else if (uFxType == 30) {
    // signal_interference
    float dist = uDistort / 100.0;
    float bandAct = step(0.45 - 0.35 * dist, sin(uv.y * uResolution.y / 40.0 + ph * 5.0));
    float tear = sin(uv.y * uResolution.y / 8.0 + 6.28318 * uFreq * ph) * bandAct * dist * 45.0 * texel.x;
    float off = uRgbOff * 0.5 * texel.x;
    vec3 col = vec3(sampleClamped(uBase, uv + vec2(tear + off, 0.0)).r, sampleClamped(uBase, uv + vec2(tear, 0.0)).g, sampleClamped(uBase, uv + vec2(tear - off, 0.0)).b);
    float snow = (hash12(floor(uv * uResolution * 0.5) + ph * 60.0) - 0.5) * 0.2 * step(0.55, sin(uv.y * uResolution.y / 35.0 + ph * 7.0));
    outCol = clamp(col + snow, 0.0, 1.0);
  } else if (uFxType == 31) {
    // mirror
    vec2 muv = uv;
    if (uMirrorMode == 0 || uMirrorMode == 2) muv.x = muv.x < 0.5 ? muv.x : 1.0 - muv.x;
    if (uMirrorMode == 1 || uMirrorMode == 2) muv.y = muv.y < 0.5 ? muv.y : 1.0 - muv.y;
    outCol = sampleClamped(uBase, muv);
  }
  // --- 32..38: Light & Cinematic ---
  else if (uFxType == 32) {
    // neon_glow
    vec3 neon = texture(uBlurTex, uv).rgb;
    outCol = 1.0 - (1.0 - base) * (1.0 - neon * 0.9);
  } else if (uFxType == 33) {
    // bloom
    vec3 bl = texture(uBlurTex, uv).rgb;
    outCol = 1.0 - (1.0 - base) * (1.0 - bl * 0.85);
  } else if (uFxType == 34) {
    // lens_flare
    vec2 center = vec2(0.5 + 0.35 * sin(1.2 * ph), 0.5 - 0.3 * cos(0.9 * ph));
    float orb = exp(-pow(length(uv - center) / 0.16, 2.0));
    float streak = exp(-pow((uv.y - center.y) / 0.025, 2.0)) * exp(-pow((uv.x - center.x) / 0.45, 2.0));
    outCol = clamp(base + uFlashCol * (0.55 * orb + 0.65 * streak), 0.0, 1.0);
  } else if (uFxType == 35) {
    // light_leak
    vec2 center = vec2(0.5 + 0.4 * sin(ph), 0.15);
    float sigma = 0.45 + 0.45 * (uFalloff / 100.0);
    float wash = 0.65 * exp(-pow(length(uv - center) / sigma, 2.0));
    outCol = clamp(base + uFlashCol * wash, 0.0, 1.0);
  } else if (uFxType == 36) {
    // film_burn
    float edge = length((uv - 0.5) * 2.0);
    float wave = 0.5 + 0.5 * sin(3.14159 * ph + edge * 2.5);
    float burn = 0.8 * pow(clamp(edge - 0.25 + 0.3 * wave, 0.0, 1.0), 2.0);
    outCol = clamp(base + uFlashCol * burn, 0.0, 1.0);
  } else if (uFxType == 37) {
    // film_grain
    float gs = max(1.0, uGrainSize);
    float n = (hash12(floor((uv * uResolution) / gs) + vec2(ph * 17.3, ph * 31.7)) - 0.5) * (0.14 * gs * 0.5);
    outCol = clamp(base + n, 0.0, 1.0);
  } else if (uFxType == 38) {
    // cinematic_flicker
    float fDelta = 0.065 * sin(6.28318 * uFreq * ph) + 0.025 * cos(15.708 * uFreq * ph);
    outCol = clamp(base + fDelta, 0.0, 1.0);
  }
  // --- 39..44: Trail & Retro ---
  else if (uFxType == 39) {
    // echo_trail
    vec3 sum = base;
    float wSum = 1.0;
    float w = uDecay;
    int maxN = min(uHistCount, max(0, uTrailLen - 1));
    for (int i = 0; i < 5; i++) {
      if (i >= maxN) break;
      sum += sampleHist(i, uv) * w;
      wSum += w;
      w *= uDecay;
    }
    outCol = sum / wSum;
  } else if (uFxType == 40) {
    // ghosting
    vec3 trail = base;
    float wSum = 1.0;
    float w = uDecay;
    int maxN = min(uHistCount, max(0, uTrailLen - 1));
    vec2 shift = vec2(uAmp * 0.6 * texel.x, 0.0);
    for (int i = 0; i < 5; i++) {
      if (i >= maxN) break;
      vec3 h = vec3(sampleHist(i, uv + shift).r, sampleHist(i, uv).g, sampleHist(i, uv - shift).b);
      trail += h * w;
      wSum += w;
      w *= uDecay;
    }
    trail /= wSum;
    outCol = 1.0 - (1.0 - base) * (1.0 - trail * 0.62);
  } else if (uFxType == 41) {
    // double_exposure
    vec3 delayed = uHistCount > 0 ? sampleHist(min(uHistCount - 1, max(0, uTrailLen - 2)), (uv - 0.5) / max(1.02, uZoom) + 0.5) : base;
    outCol = 1.0 - (1.0 - base) * (1.0 - delayed * clamp(uDecay * 0.85, 0.1, 0.9));
  } else if (uFxType == 42) {
    // retro_crt
    float px = max(2.0, uPixelSize);
    float yPx = uv.y * uResolution.y;
    float xPx = uv.x * uResolution.x;
    float scan = 0.76 + 0.24 * cos(6.28318 * yPx / px);
    float vig = 1.0 - 0.45 * (uFalloff / 100.0) * dot((uv - 0.5) * 2.0, (uv - 0.5) * 2.0);
    vec3 triad = vec3(
      0.9 + 0.15 * sin(6.28318 * xPx / px),
      0.9 + 0.15 * sin(6.28318 * (xPx + px / 3.0) / px),
      0.9 + 0.15 * sin(6.28318 * (xPx + 2.0 * px / 3.0) / px)
    );
    outCol = clamp(base * scan * vig * triad, 0.0, 1.0);
  } else if (uFxType == 43) {
    // scanlines
    float px = max(2.0, uPixelSize);
    float m = mod(uv.y * uResolution.y, px);
    outCol = base * (m < max(1.0, floor(px * 0.5)) ? 0.42 : 1.0);
  } else if (uFxType == 44) {
    // old_film
    vec3 sepia = vec3(
      dot(base, vec3(0.393, 0.769, 0.189)),
      dot(base, vec3(0.349, 0.686, 0.168)),
      dot(base, vec3(0.272, 0.534, 0.131))
    );
    float gs = max(1.0, uGrainSize);
    float n = (hash12(floor((uv * uResolution) / gs) + vec2(ph * 13.7)) - 0.5) * 0.12;
    float vig = 1.0 - 0.55 * (uFalloff / 100.0) * dot((uv - 0.5) * 2.0, (uv - 0.5) * 2.0);
    outCol = clamp((sepia + n) * vig, 0.0, 1.0);
  }

  fragColor = vec4(applyBlend(base, outCol, uStrength, uBlendMode), 1.0);
}
`;

// Simple texture blit shader
const BLIT_FRAGMENT_SHADER = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
void main() {
  fragColor = texture(uTex, vUv);
}
`;

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

function linkProgram(gl, vsSource, fsSource) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSource);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function createTarget(gl, w, h) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  const fbo = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fbo, w, h };
}

function deleteTarget(gl, tgt) {
  if (!tgt) return;
  gl.deleteFramebuffer(tgt.fbo);
  gl.deleteTexture(tgt.tex);
}

export function createWebGl2EffectRenderer(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const mainProg = linkProgram(gl, COLOR_VERTEX_SHADER, MAIN_FRAGMENT_SHADER);
  const prepProg = linkProgram(gl, COLOR_VERTEX_SHADER, PREP_FRAGMENT_SHADER);
  const blurProg = linkProgram(gl, COLOR_VERTEX_SHADER, BLUR_FRAGMENT_SHADER);
  const blitProg = linkProgram(gl, COLOR_VERTEX_SHADER, BLIT_FRAGMENT_SHADER);
  if (!mainProg || !prepProg || !blurProg || !blitProg) {
    if (mainProg) gl.deleteProgram(mainProg);
    if (prepProg) gl.deleteProgram(prepProg);
    if (blurProg) gl.deleteProgram(blurProg);
    if (blitProg) gl.deleteProgram(blitProg);
    return null;
  }

  const posBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  const srcTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, srcTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const uMain = {};
  for (const name of [
    'uBase', 'uBlurTex', 'uHist0', 'uHist1', 'uHist2', 'uHist3', 'uHist4', 'uHistCount',
    'uResolution', 'uFxType', 'uBlendMode', 'uStrength', 'uPhaseTime', 'uLocalTime',
    'uDuration', 'uSpeed', 'uFreq', 'uAmp', 'uZoom', 'uRotDeg', 'uRadius', 'uThreshold',
    'uFlashInten', 'uFlashCol', 'uRgbOff', 'uDistort', 'uGrainSize', 'uPixelSize',
    'uTrailLen', 'uDecay', 'uColorize', 'uFalloff', 'uDirMode', 'uTintAnimated', 'uMirrorMode',
  ]) uMain[name] = gl.getUniformLocation(mainProg, name);

  const uPrep = {
    uTex: gl.getUniformLocation(prepProg, 'uTex'),
    uTexelSize: gl.getUniformLocation(prepProg, 'uTexelSize'),
    uPrepMode: gl.getUniformLocation(prepProg, 'uPrepMode'),
    uThreshold: gl.getUniformLocation(prepProg, 'uThreshold'),
    uTint: gl.getUniformLocation(prepProg, 'uTint'),
  };
  const uBlur = {
    uTex: gl.getUniformLocation(blurProg, 'uTex'),
    uDirPx: gl.getUniformLocation(blurProg, 'uDirPx'),
  };
  const uBlit = { uTex: gl.getUniformLocation(blitProg, 'uTex') };

  let disposed = false;
  let ping = null;
  let pong = null;
  let blurA = null;
  let blurB = null;
  let history = [];
  let fboSize = { w: 0, h: 0 };

  function ensureTargets(w, h) {
    if (fboSize.w === w && fboSize.h === h && ping && pong && blurA && blurB) return;
    deleteTarget(gl, ping);
    deleteTarget(gl, pong);
    deleteTarget(gl, blurA);
    deleteTarget(gl, blurB);
    for (const hTgt of history) deleteTarget(gl, hTgt);
    history = [];
    ping = createTarget(gl, w, h);
    pong = createTarget(gl, w, h);
    blurA = createTarget(gl, w, h);
    blurB = createTarget(gl, w, h);
    fboSize = { w, h };
  }

  function bindQuad(prog) {
    gl.useProgram(prog);
    const loc = gl.getAttribLocation(prog, 'aPos');
    if (loc >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    }
  }

  function drawPass(prog, targetFbo, w, h) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, targetFbo);
    gl.viewport(0, 0, w, h);
    bindQuad(prog);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  function clearHistory() {
    for (const hTgt of history) deleteTarget(gl, hTgt);
    history = [];
  }

  function pushHistory(sourceTex, w, h) {
    if (history.length >= MAX_TEMPORAL_HISTORY) {
      const oldest = history.pop();
      deleteTarget(gl, oldest);
    }
    const slot = createTarget(gl, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, sourceTex);
    gl.useProgram(blitProg);
    gl.uniform1i(uBlit.uTex, 0);
    drawPass(blitProg, slot.fbo, w, h);
    history.unshift(slot);
  }

  function runTwoPassBlur(inputTex, w, h, prepMode, radiusPx, thresholdNorm, tintRgb) {
    let blurSource = inputTex;
    if (prepMode >= 0) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, inputTex);
      gl.useProgram(prepProg);
      gl.uniform1i(uPrep.uTex, 0);
      gl.uniform2f(uPrep.uTexelSize, 1 / w, 1 / h);
      gl.uniform1i(uPrep.uPrepMode, prepMode);
      gl.uniform1f(uPrep.uThreshold, thresholdNorm);
      gl.uniform3f(uPrep.uTint, tintRgb[0], tintRgb[1], tintRgb[2]);
      drawPass(prepProg, blurB.fbo, w, h);
      blurSource = blurB.tex;
    }
    const rad = Math.max(1, radiusPx);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blurSource);
    gl.useProgram(blurProg);
    gl.uniform1i(uBlur.uTex, 0);
    gl.uniform2f(uBlur.uDirPx, rad / w, 0);
    drawPass(blurProg, blurA.fbo, w, h);

    gl.bindTexture(gl.TEXTURE_2D, blurA.tex);
    gl.uniform2f(uBlur.uDirPx, 0, rad / h);
    drawPass(blurProg, blurB.fbo, w, h);
  }

  function render(sourceElement, activeEffects, playhead, recordTemporalHistory = false) {
    if (disposed || gl.isContextLost() || !sourceElement) return false;
    const width = Math.max(2, sourceElement.videoWidth || sourceElement.width || canvas.width || 360);
    const height = Math.max(2, sourceElement.videoHeight || sourceElement.height || canvas.height || 640);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ensureTargets(width, height);

    try {
      gl.bindTexture(gl.TEXTURE_2D, srcTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sourceElement);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    } catch {
      return false;
    }

    let currentTex = srcTex;
    let needsHistoryPush = false;

    for (let i = 0; i < (activeEffects?.length ?? 0); i++) {
      const fx = activeEffects[i];
      const localTime = Math.max(0, playhead - fx.start);
      const ev = evaluateEffectAtTime(fx, localTime);
      if (!ev || ev.strength <= 0.0005) continue;

      const fxIndex = EFFECT_TYPE_INDEX[fx.type];
      if (fxIndex === undefined) continue;
      const p = ev.params;
      const tintRgb = hexToRgbNorm(p.flashColor);
      if (ev.preset.temporal) needsHistoryPush = true;

      // Multi-pass blur/halo/glow pre-passes
      if (fx.type === 'halo_blur' || fx.type === 'bloom') {
        runTwoPassBlur(currentTex, width, height, 0, (p.radius ?? 20) * 0.65, (p.threshold ?? 52) / 100, tintRgb);
      } else if (fx.type === 'neon_glow') {
        runTwoPassBlur(currentTex, width, height, 1, (p.radius ?? 14) * 0.45, (p.threshold ?? 45) / 100, tintRgb);
      } else if (fx.type === 'dreamy_blur') {
        runTwoPassBlur(currentTex, width, height, 2, (p.radius ?? 20) * 0.65, 0.4, tintRgb);
      } else if (fx.type === 'gaussian_blur' || fx.type === 'lens_blur') {
        runTwoPassBlur(currentTex, width, height, -1, (p.radius ?? 16) * 0.6, 0.5, tintRgb);
      }

      gl.useProgram(mainProg);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, currentTex);
      gl.uniform1i(uMain.uBase, 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, blurB.tex);
      gl.uniform1i(uMain.uBlurTex, 1);

      const hSlots = [uMain.uHist0, uMain.uHist1, uMain.uHist2, uMain.uHist3, uMain.uHist4];
      for (let hIdx = 0; hIdx < 5; hIdx++) {
        gl.activeTexture(gl.TEXTURE2 + hIdx);
        gl.bindTexture(gl.TEXTURE_2D, history[hIdx]?.tex ?? currentTex);
        gl.uniform1i(hSlots[hIdx], 2 + hIdx);
      }
      gl.uniform1i(uMain.uHistCount, Math.min(5, history.length));

      gl.uniform2f(uMain.uResolution, width, height);
      gl.uniform1i(uMain.uFxType, fxIndex);
      gl.uniform1i(uMain.uBlendMode, BLEND_MODE_INDEX[p.blendMode ?? 'normal'] ?? 0);
      gl.uniform1f(uMain.uStrength, ev.strength);
      gl.uniform1f(uMain.uPhaseTime, ev.phaseTime);
      gl.uniform1f(uMain.uLocalTime, localTime);
      gl.uniform1f(uMain.uDuration, fx.duration);
      gl.uniform1f(uMain.uSpeed, p.speed ?? 1);
      gl.uniform1f(uMain.uFreq, fx.type.includes('flash') || fx.type === 'beat_pulse' ? Math.max(0.25, ev.cappedFlashHz / Math.max(0.25, p.speed ?? 1)) : (p.frequency ?? 2));
      gl.uniform1f(uMain.uAmp, p.amplitude ?? 14);
      gl.uniform1f(uMain.uZoom, p.zoom ?? 1.15);
      gl.uniform1f(uMain.uRotDeg, p.rotation ?? 12);
      gl.uniform1f(uMain.uRadius, p.radius ?? 16);
      gl.uniform1f(uMain.uThreshold, p.threshold ?? 52);
      gl.uniform1f(uMain.uFlashInten, p.flashIntensity ?? 60);
      gl.uniform3f(uMain.uFlashCol, tintRgb[0], tintRgb[1], tintRgb[2]);
      gl.uniform1f(uMain.uRgbOff, p.rgbOffset ?? 8);
      gl.uniform1f(uMain.uDistort, p.distortion ?? 45);
      gl.uniform1f(uMain.uGrainSize, p.grainSize ?? 2);
      gl.uniform1f(uMain.uPixelSize, p.pixelSize ?? 12);
      gl.uniform1i(uMain.uTrailLen, Math.max(2, Math.min(6, Math.round(p.trailLength ?? 4))));
      gl.uniform1f(uMain.uDecay, p.decay ?? 0.65);
      gl.uniform1f(uMain.uColorize, p.colorize ?? 75);
      gl.uniform1f(uMain.uFalloff, p.falloff ?? 40);
      gl.uniform1i(uMain.uDirMode, DIR_INDEX[p.direction ?? 'horizontal'] ?? 0);
      gl.uniform1i(uMain.uTintAnimated, (p.tintMode ?? 'animated') === 'animated' ? 1 : 0);
      gl.uniform1i(uMain.uMirrorMode, MIRROR_INDEX[p.mirrorMode ?? 'horizontal'] ?? 0);

      const destTarget = currentTex === ping.tex ? pong : ping;
      drawPass(mainProg, destTarget.fbo, width, height);
      currentTex = destTarget.tex;
    }

    if (recordTemporalHistory && needsHistoryPush) {
      pushHistory(srcTex, width, height);
    }

    // Final blit to canvas screen
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, currentTex);
    gl.useProgram(blitProg);
    gl.uniform1i(uBlit.uTex, 0);
    drawPass(blitProg, null, width, height);
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearHistory();
    deleteTarget(gl, ping);
    deleteTarget(gl, pong);
    deleteTarget(gl, blurA);
    deleteTarget(gl, blurB);
    gl.deleteTexture(srcTex);
    gl.deleteBuffer(posBuf);
    gl.deleteProgram(mainProg);
    gl.deleteProgram(prepProg);
    gl.deleteProgram(blurProg);
    gl.deleteProgram(blitProg);
  }

  return { render, clearHistory, dispose };
}

/**
 * Lightweight procedural 2D card demonstration for EffectsPanel thumbnails.
 */
export function drawEffectPresetThumbnail(canvas, preset, phase = 0.5) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  // Clean synthetic gradient + subject circle
  const bg = ctx.createLinearGradient(0, 0, w, h);
  bg.addColorStop(0, '#1e293b');
  bg.addColorStop(1, '#334155');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const p = phase;
  const wave = 0.5 + 0.5 * Math.sin(p * Math.PI * 2);
  let ox = 0;
  let oy = 0;
  let scale = 1;
  let rot = 0;

  if (preset.id === 'vibration_flash' || preset.id === 'camera_shake' || preset.id === 'earthquake' || preset.id === 'electric_flash') {
    ox = Math.sin(p * 28) * 3;
    oy = Math.cos(p * 23) * 2;
  } else if (preset.id === 'pulse_zoom' || preset.id === 'beat_pulse' || preset.id === 'impact_flash') {
    scale = 1 + 0.16 * wave;
  } else if (preset.id === 'swing') {
    rot = Math.sin(p * Math.PI * 2) * 0.2;
  } else if (preset.id === 'bounce') {
    oy = -Math.abs(Math.sin(p * Math.PI * 2)) * 5;
  }

  ctx.save();
  ctx.translate(w / 2 + ox, h / 2 + oy);
  ctx.rotate(rot);
  ctx.scale(scale, scale);
  ctx.fillStyle = preset.id === 'colorize_bw' ? '#94a3b8' : '#38bdf8';
  ctx.beginPath();
  ctx.arc(-8, 0, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = preset.id === 'colorize_bw' ? (preset.defaults?.flashColor || '#60a5fa') : '#f472b6';
  ctx.beginPath();
  ctx.arc(9, -2, 7, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  if (preset.id === 'halo_blur' || preset.id === 'bloom' || preset.id === 'dreamy_blur') {
    const glow = ctx.createRadialGradient(w * 0.5, h * 0.5, 2, w * 0.5, h * 0.5, w * 0.45);
    glow.addColorStop(0, 'rgba(255,255,255,0.65)');
    glow.addColorStop(1, 'rgba(56,189,248,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
  } else if (preset.isFlash) {
    ctx.fillStyle = `rgba(255,255,255,${(0.55 * Math.pow(wave, 2)).toFixed(2)})`;
    ctx.fillRect(0, 0, w, h);
  } else if (preset.id === 'rgb_split' || preset.id === 'chromatic_aberration' || preset.id === 'digital_glitch' || preset.id === 'vhs_glitch') {
    ctx.fillStyle = 'rgba(239,68,68,0.45)';
    ctx.fillRect(6, h * 0.35, w - 16, 4);
    ctx.fillStyle = 'rgba(34,211,238,0.45)';
    ctx.fillRect(10, h * 0.55, w - 16, 4);
  } else if (preset.id === 'scanlines' || preset.id === 'retro_crt') {
    ctx.fillStyle = 'rgba(0,0,0,0.45)';
    for (let y = 0; y < h; y += 4) ctx.fillRect(0, y, w, 1.5);
  } else if (preset.id === 'pixelate') {
    ctx.fillStyle = 'rgba(248,250,252,0.22)';
    for (let x = 0; x < w; x += 8) {
      for (let y = 0; y < h; y += 8) if ((x + y) % 16 === 0) ctx.fillRect(x, y, 7, 7);
    }
  } else if (preset.id === 'mirror') {
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.beginPath();
    ctx.moveTo(w / 2, 0);
    ctx.lineTo(w / 2, h);
    ctx.stroke();
  }
}
