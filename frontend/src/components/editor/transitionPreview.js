/**
 * Dual-texture real-time WebGL2 transition preview renderer and lightweight
 * 2D procedural hover-animated preset thumbnails.
 *
 * Clean-room GLSL & Canvas adaptation aligned with shared/edl/transitions.mjs
 * (FilmCraft commit 5997f09e0f45bd8b94a382194bcfebe0537d5206, MIT OR Apache-2.0,
 * Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors).
 */
import {
  directionVector,
  evaluateTransitionProgress,
  normalizeTransition,
  parseHexRgb01,
  TRANSITION_PRESETS,
} from '../../../../shared/edl/transitions.mjs';
import { DEFAULT_COLOR_GRADE, resolveEffectiveColorGrade } from '../../../../shared/edl/color.mjs';
import {
  COLOR_VERTEX_SHADER,
  GLSL_COLOR_HELPERS,
  buildShaderUniforms,
} from './colorPreview.js';

export const TX_TYPE_INDEX = Object.freeze(
  Object.fromEntries(TRANSITION_PRESETS.map((p, idx) => [p.id, idx])),
);

const TX_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTexA;
uniform sampler2D uTexB;
uniform vec2 uResolution;
uniform int uTxType;
uniform float uP;
uniform float uEased;
uniform vec2 uDir;
uniform float uSpinSign;
uniform float uModeVal;
uniform float uInten;
uniform float uZoom;
uniform float uBlur;
uniform float uShake;
uniform float uFreq;
uniform float uRgbSplit;
uniform float uFeather;
uniform vec3 uFlashCol;

uniform int uHasPointA;
uniform vec3 uExpWbA;
uniform float uBrightA;
uniform float uHlA;
uniform float uShA;
uniform float uContrastNormA;
uniform float uFadedA;
uniform vec3 uSplitShadowA;
uniform vec3 uSplitHighlightA;
uniform float uSatA;
uniform float uVibA;
uniform float uMonoA;

uniform int uHasPointB;
uniform vec3 uExpWbB;
uniform float uBrightB;
uniform float uHlB;
uniform float uShB;
uniform float uContrastNormB;
uniform float uFadedB;
uniform vec3 uSplitShadowB;
uniform vec3 uSplitHighlightB;
uniform float uSatB;
uniform float uVibB;
uniform float uMonoB;

${GLSL_COLOR_HELPERS}

vec3 applyGrade(vec3 rgb, int hasPt, vec3 expWb, float bright, float hl, float sh,
    float contrastNorm, float faded, vec3 splitSh, vec3 splitHl, float sat, float vib, float mono) {
  vec3 q = clamp(rgb, 0.0, 1.0);
  if (hasPt == 0) return q;
  q = linearToSrgb(srgbToLinear(q) * expWb);
  q = applyBright(q, bright);
  if (abs(hl) > 1e-6 || abs(sh) > 1e-6) {
    float l = clamp(luma709(q), 0.0, 1.0);
    float ws = pow(1.0 - l, 3.0);
    float whl = pow(l, 3.0);
    float nl = max(0.0, l + sh * 0.35 * ws + hl * 0.35 * whl);
    float k = l > 1e-5 ? min(nl / l, 1.0 + max(nl - l, 0.0) / 0.02) : 1.0;
    float add = nl - max(l, 0.0) * k;
    q = clamp(q * k + add, 0.0, 1.0);
  }
  q = smoothstepContrast(q, contrastNorm);
  if (faded > 1e-6) q = clamp(q * (1.0 - 0.25 * faded) + 0.12 * faded, 0.0, 1.0);
  float l2 = clamp(luma709(q), 0.0, 1.0);
  q = clamp(q + (splitSh - 0.5) * 0.3 * (1.0 - l2) + (splitHl - 0.5) * 0.3 * l2, 0.0, 1.0);
  if (abs(sat - 1.0) > 1e-6 || abs(vib) > 1e-6 || mono > 1e-6) {
    float l3 = clamp(luma709(q), 0.0, 1.0);
    float maxC = max(q.r, max(q.g, q.b));
    float minC = min(q.r, min(q.g, q.b));
    float curSat = clamp(maxC - minC, 0.0, 1.0);
    float cg = max(0.0, sat + vib * (1.0 - curSat) * 0.9);
    q = clamp(vec3(l3) + (q - vec3(l3)) * cg, 0.0, 1.0);
    if (mono > 1e-6) q = mix(q, vec3(clamp(luma709(q), 0.0, 1.0)), mono);
  }
  return q;
}

vec3 sampleA(vec2 uv) {
  return applyGrade(texture(uTexA, clamp(uv, 0.0, 1.0)).rgb,
    uHasPointA, uExpWbA, uBrightA, uHlA, uShA, uContrastNormA, uFadedA, uSplitShadowA, uSplitHighlightA, uSatA, uVibA, uMonoA);
}

vec3 sampleB(vec2 uv) {
  return applyGrade(texture(uTexB, clamp(uv, 0.0, 1.0)).rgb,
    uHasPointB, uExpWbB, uBrightB, uHlB, uShB, uContrastNormB, uFadedB, uSplitShadowB, uSplitHighlightB, uSatB, uVibB, uMonoB);
}

float bell(float p) {
  float t = 4.0 * p * (1.0 - p);
  return t * t * (3.0 - 2.0 * t);
}

vec2 zoomUv(vec2 uv, float z) {
  return (uv - 0.5) / max(0.2, z) + 0.5;
}

vec2 rotateUv(vec2 uv, float ang, float z) {
  vec2 d = (uv - 0.5) * uResolution / max(0.2, z);
  float c = cos(ang), s = sin(ang);
  vec2 r = vec2(d.x * c - d.y * s, d.x * s + d.y * c);
  return r / uResolution + 0.5;
}

vec3 blurA(vec2 uv, vec2 delta) {
  vec3 acc = vec3(0.0);
  for (int i = -2; i <= 2; i++) acc += sampleA(uv + delta * (float(i) * 0.5));
  return acc * 0.2;
}

vec3 blurB(vec2 uv, vec2 delta) {
  vec3 acc = vec3(0.0);
  for (int i = -2; i <= 2; i++) acc += sampleB(uv + delta * (float(i) * 0.5));
  return acc * 0.2;
}

vec3 rgbMix(vec2 uv, vec2 rgbOff, float k) {
  float r = mix(sampleA(uv + rgbOff).r, sampleB(uv + rgbOff).r, k);
  float g = mix(sampleA(uv).g, sampleB(uv).g, k);
  float b = mix(sampleA(uv - rgbOff).b, sampleB(uv - rgbOff).b, k);
  return vec3(r, g, b);
}

float hash21(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

void main() {
  float p = clamp(uP, 0.0, 1.0);
  float e = clamp(uEased, 0.0, 1.0);
  float b = bell(p);
  float midMix = smoothstep(0.3, 0.7, e);
  vec2 uv = vUv;
  vec3 col = mix(sampleA(uv), sampleB(uv), e);

  if (uTxType == 0) { // smooth_zoom
    float zSpan = uZoom - 1.0;
    float za = uModeVal < 0.0 ? 1.0 + zSpan * (1.0 - pow(clamp(p * 2.0, 0.0, 1.0), 2.0)) : 1.0 + zSpan * pow(clamp(p * 2.0, 0.0, 1.0), 2.0);
    float zb = uModeVal < 0.0 ? mix(1.0 / uZoom, 1.0, clamp((p - 0.5) * 2.0, 0.0, 1.0)) : 1.0 + zSpan * pow(1.0 - clamp((p - 0.5) * 2.0, 0.0, 1.0), 2.0);
    vec2 d = (uv - 0.5) * (uBlur * 0.03 * b);
    col = mix(blurA(zoomUv(uv, za), d), blurB(zoomUv(uv, zb), d), midMix);
  } else if (uTxType == 1) { // punch_zoom
    float zSpan = uZoom - 1.0;
    float za = 1.0 + zSpan * pow(e, 2.4);
    float zb = 1.0 + zSpan * 0.65 * (1.0 - pow(e, 0.75));
    col = mix(sampleA(zoomUv(uv, za)), sampleB(zoomUv(uv, zb)), midMix);
    col = clamp(0.5 + (col - 0.5) * (1.0 + 0.28 * uInten * b), 0.0, 1.0);
  } else if (uTxType == 2) { // radial_blur_zoom
    float zSpan = uZoom - 1.0;
    float za = 1.0 + zSpan * pow(e, 1.8);
    float zb = 1.0 + zSpan * pow(1.0 - e, 1.8);
    vec2 ray = (uv - 0.5) * (0.2 * max(0.2, uBlur) * b);
    col = mix(blurA(zoomUv(uv, za), ray), blurB(zoomUv(uv, zb), ray), midMix);
  } else if (uTxType == 3) { // spin_zoom
    float maxAng = uSpinSign * 1.4;
    float z = 1.0 + (uZoom - 1.0) * b;
    vec2 uvA = rotateUv(uv, maxAng * pow(p, 1.7), z);
    vec2 uvB = rotateUv(uv, -maxAng * pow(1.0 - p, 1.7), z);
    vec2 d = (uv - 0.5) * (uBlur * 0.04 * b);
    col = mix(blurA(uvA, d), blurB(uvB, d), midMix);
  } else if (uTxType == 4) { // warp_zoom
    vec2 d = uv - 0.5;
    float r2 = dot(d, d);
    float z = 1.0 + (uZoom - 1.0) * b;
    float warp = uModeVal * 0.45 * uInten * b;
    vec2 wUv = clamp(d * ((1.0 + warp * r2) / z) + 0.5, 0.0, 1.0);
    float ch = (8.0 * uInten * b) / max(uResolution.x, 1.0);
    col = rgbMix(wUv, vec2(ch, 0.0), midMix);
  } else if (uTxType == 5) { // white_flash
    float cut = smoothstep(0.44, 0.56, p);
    float fl = uInten * 0.92 * exp(-pow((p - 0.5) / 0.14, 2.0));
    col = clamp(mix(mix(sampleA(uv), sampleB(uv), cut), uFlashCol, fl), 0.0, 1.0);
  } else if (uTxType == 6) { // black_flash
    float cut = smoothstep(0.44, 0.56, p);
    float fl = uInten * 0.96 * exp(-pow((p - 0.5) / 0.13, 2.0));
    col = clamp(mix(sampleA(uv), sampleB(uv), cut) * (1.0 - fl), 0.0, 1.0);
  } else if (uTxType == 7) { // flash_zoom
    float zSpan = uZoom - 1.0;
    float za = 1.0 + zSpan * pow(clamp(p * 2.0, 0.0, 1.0), 2.0);
    float zb = 1.0 + zSpan * pow(1.0 - clamp((p - 0.5) * 2.0, 0.0, 1.0), 2.0);
    float fl = uInten * 0.88 * exp(-pow((p - 0.5) / 0.15, 2.0));
    col = clamp(mix(mix(sampleA(zoomUv(uv, za)), sampleB(zoomUv(uv, zb)), midMix), uFlashCol, fl), 0.0, 1.0);
  } else if (uTxType == 8) { // rgb_flash
    float fl = uInten * 0.78 * exp(-pow((p - 0.5) / 0.15, 2.0));
    vec2 off = vec2((uRgbSplit * b) / max(uResolution.x, 1.0), 0.0);
    col = clamp(rgbMix(uv, off, midMix) + uFlashCol * fl, 0.0, 1.0);
  } else if (uTxType == 9) { // lens_flare_sweep
    vec2 fPos = vec2(0.5) + uDir * 0.95 * (e - 0.5);
    vec2 delta = (uv - fPos) * vec2(uResolution.x / max(uResolution.y, 1.0), 1.0);
    float d2 = dot(delta, delta);
    float core = exp(-d2 / (0.09 * 0.09)) * 1.6 + exp(-d2 / (0.32 * 0.32)) * 0.55;
    float streak = exp(-abs(uv.y - fPos.y) / 0.018) * exp(-abs(uv.x - fPos.x) / 0.42) * 1.25;
    col = clamp(mix(sampleA(uv), sampleB(uv), midMix) + uFlashCol * ((core + streak) * uInten * 0.85 * b), 0.0, 1.0);
  } else if (uTxType == 10) { // light_leak
    vec2 c1 = vec2(0.15 + 0.7 * e, 0.3 + 0.35 * sin(p * 3.14159));
    vec2 c2 = vec2(0.85 - 0.65 * e, 0.68 - 0.25 * sin(p * 3.14159));
    float g1 = exp(-dot(uv - c1, uv - c1) / (0.36 * 0.36));
    float g2 = exp(-dot(uv - c2, uv - c2) / (0.28 * 0.28));
    col = clamp(mix(sampleA(uv), sampleB(uv), midMix) + uFlashCol * ((g1 * 0.85 + g2 * 0.65) * uInten * b), 0.0, 1.0);
  } else if (uTxType == 11) { // film_burn
    vec2 px = uv * uResolution;
    float n = 0.5 + 0.28 * sin(px.x * 0.014 + px.y * 0.009) * cos(px.y * 0.013 - px.x * 0.007) + 0.22 * sin(px.x * 0.031 - px.y * 0.024);
    vec3 a = sampleA(uv);
    float lumA = luma709(a);
    float fld = 0.58 * n + 0.42 * (1.0 - lumA * 0.65);
    float sw = max(0.06, uFeather * 0.25);
    float thr = -sw + e * (1.0 + 2.0 * sw);
    float d = fld - thr;
    float k = 1.0 - smoothstep(-sw * 0.35, sw * 0.35, d);
    float edge = exp(-pow(d / (sw * 0.55), 2.0)) * b * uInten * 1.45;
    float charred = 1.0 - 0.45 * exp(-pow(max(d, 0.0) / sw, 2.0)) * b;
    col = clamp(mix(a, sampleB(uv), k) * charred + uFlashCol * edge, 0.0, 1.0);
  } else if (uTxType >= 12 && uTxType <= 15) { // smooth_slide, warp_slide, whip_pan, elastic_push
    float prog = e;
    if (uTxType == 14) {
      float s0 = 1.0 / (1.0 + exp(7.0));
      float s1 = 1.0 / (1.0 + exp(-7.0));
      prog = (1.0 / (1.0 + exp(-(p - 0.5) * 14.0)) - s0) / (s1 - s0);
    } else if (uTxType == 15) {
      float wOsc = (2.0 + 4.0 * uInten) * 3.14159;
      float kDec = 4.0 + 6.0 * (1.0 - uInten);
      float u = pow(p, 1.5);
      prog = (1.0 - exp(-kDec * u) * cos(wOsc * u)) + u * exp(-kDec) * cos(wOsc);
    }
    float shear = uTxType == 13 ? uInten * 0.14 * b * sin((abs(uDir.x) > 0.1 ? uv.y : uv.x) * 3.14159) : 0.0;
    vec2 shift = (prog + shear) * uDir;
    vec2 uvA = uv - shift;
    vec2 uvB = uv - shift + uDir;
    bool inA = uvA.x >= 0.0 && uvA.x < 1.0 && uvA.y >= 0.0 && uvA.y < 1.0;
    vec2 d = uDir * (uBlur * 0.05 * b);
    col = inA ? blurA(uvA, d) : blurB(uvB, d);
  } else if (uTxType == 16) { // smooth_spin
    float halfTurn = uSpinSign * 3.14159;
    float s = 1.0 + 0.25 * uInten * b;
    if (p < 0.5) {
      float ang = halfTurn * 0.5 * pow(clamp(p * 2.0, 0.0, 1.0), 2.0);
      col = sampleA(rotateUv(uv, ang, s));
    } else {
      float ang = -halfTurn * 0.5 * pow(1.0 - clamp((p - 0.5) * 2.0, 0.0, 1.0), 2.0);
      col = sampleB(rotateUv(uv, ang, s));
    }
  } else if (uTxType == 17) { // rgb_split
    vec2 shift = (abs(uDir.x) + abs(uDir.y) > 0.1 ? uDir : vec2(1.0, 0.0)) * ((uRgbSplit * uInten * b) / max(uResolution.x, 1.0));
    col = rgbMix(uv, shift, midMix);
  } else if (uTxType == 18) { // digital_glitch
    float stepT = floor(p * 24.0);
    float band = floor(uv.y * 14.0);
    float rnd = hash21(vec2(band, stepT)) - 0.5;
    float gate = abs(sin(band * 19.3 + stepT * 41.7)) > 0.45 ? 1.0 : 0.0;
    float ox = gate * rnd * 0.22 * uInten * b;
    float swap = clamp((hash21(vec2(band, 9.0)) < 0.3 + 0.4 * p ? 1.0 : 0.0) * b + midMix * (1.0 - b), 0.0, 1.0);
    vec2 rgbOff = vec2((uRgbSplit * uInten * b) / max(uResolution.x, 1.0), 0.0);
    col = rgbMix(vec2(uv.x - ox, uv.y), rgbOff, swap);
  } else if (uTxType == 19 || uTxType == 20) { // camera_shake, shake_flash
    vec2 amp = vec2(uShake) / max(uResolution, vec2(1.0));
    vec2 offset = amp * b * vec2(
      0.7 * sin(p * uFreq * 6.28318) + 0.3 * cos(p * uFreq * 11.7),
      0.7 * cos(p * uFreq * 7.3) + 0.3 * sin(p * uFreq * 14.1)
    );
    vec2 sUv = zoomUv(uv, 1.0 + 0.12 * b) + offset;
    col = mix(sampleA(sUv), sampleB(sUv), midMix);
    if (uTxType == 20) {
      float fl = uInten * 0.88 * exp(-pow((p - 0.5) / 0.14, 2.0));
      col = clamp(mix(col, uFlashCol, fl), 0.0, 1.0);
    }
  } else if (uTxType == 21) { // glitch_zoom
    float z = 1.0 + (uZoom - 1.0) * pow(sin(p * 3.14159), 1.4);
    float stepT = floor(p * 24.0);
    float band = floor(uv.y * 12.0);
    float gate = abs(sin(band * 15.1 + stepT * 33.9)) > 0.5 ? 1.0 : 0.0;
    float jit = gate * (hash21(vec2(band, stepT + 7.0)) - 0.5) * 0.14 * uInten * b;
    vec2 zUv = zoomUv(uv, z) - vec2(jit, 0.0);
    vec2 rgbOff = vec2((uRgbSplit * uInten * b) / max(uResolution.x, 1.0), 0.0);
    col = rgbMix(zUv, rgbOff, midMix);
  } else if (uTxType == 22 || uTxType == 26) { // directional_wipe, soft_edge_reveal
    float sw = uTxType == 26 ? max(0.18, uFeather * 0.45) : max(0.01, uFeather * 0.25);
    float axis = uv.x;
    if (uDir.x > 0.5) axis = 1.0 - uv.x;
    else if (uDir.y < -0.5) axis = uv.y;
    else if (uDir.y > 0.5) axis = 1.0 - uv.y;
    float thr = -sw + e * (1.0 + 2.0 * sw);
    col = mix(sampleA(uv), sampleB(uv), smoothstep(-sw * 0.5, sw * 0.5, thr - axis));
  } else if (uTxType == 23) { // diagonal_mask
    float sw = max(0.015, uFeather * 0.28);
    float ax = uDir.x > 0.0 ? (1.0 - uv.x) : uv.x;
    float ay = uDir.y > 0.0 ? (1.0 - uv.y) : uv.y;
    float fld = (ax + ay) * 0.5;
    float thr = -sw + e * (1.0 + 2.0 * sw);
    col = mix(sampleA(uv), sampleB(uv), smoothstep(-sw * 0.5, sw * 0.5, thr - fld));
  } else if (uTxType == 24) { // circle_reveal
    float sw = max(0.015, uFeather * 0.22);
    float rNorm = length((uv - 0.5) * uResolution) / max(length(uResolution * 0.5), 1.0);
    float thr = -sw + e * (1.0 + 2.0 * sw);
    float m = uModeVal < 0.0 ? smoothstep(-sw * 0.5, sw * 0.5, rNorm - (1.0 - thr)) : smoothstep(-sw * 0.5, sw * 0.5, thr - rNorm);
    col = mix(sampleA(uv), sampleB(uv), m);
  } else if (uTxType == 25) { // split_reveal
    float sw = max(0.01, uFeather * 0.18);
    float d = uModeVal < 0.0 ? abs(uv.y - 0.5) * 2.0 : abs(uv.x - 0.5) * 2.0;
    float thr = -sw + e * (1.0 + 2.0 * sw);
    col = mix(sampleA(uv), sampleB(uv), smoothstep(-sw * 0.5, sw * 0.5, thr - d));
  } else if (uTxType == 27 || uTxType == 28) { // fade, cross_dissolve
    col = mix(sampleA(uv), sampleB(uv), e);
  } else if (uTxType == 29) { // dip_to_black
    col = e < 0.5 ? sampleA(uv) * (1.0 - 2.0 * e) : sampleB(uv) * (2.0 * e - 1.0);
  } else if (uTxType == 30) { // dip_to_white
    col = e < 0.5 ? mix(sampleA(uv), vec3(1.0), 2.0 * e) : mix(vec3(1.0), sampleB(uv), 2.0 * e - 1.0);
  } else if (uTxType == 31) { // film_dissolve
    float g = 1.0 + 1.2 * uInten;
    float invG = 1.0 / g;
    vec3 mixed = pow(max(sampleA(uv), vec3(0.0)), vec3(invG)) * (1.0 - e) + pow(max(sampleB(uv), vec3(0.0)), vec3(invG)) * e;
    col = clamp(pow(max(mixed, vec3(0.0)), vec3(g)), 0.0, 1.0);
  } else if (uTxType == 32) { // smooth_blur
    vec2 d = vec2(uBlur * 0.03 * b);
    col = mix(blurA(uv, d), blurB(uv, d), e);
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

function compileShader(gl, type, source) {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, source);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

function setGradeUniforms(gl, loc, suffix, resolved) {
  const u = buildShaderUniforms(resolved ?? resolveEffectiveColorGrade(DEFAULT_COLOR_GRADE));
  gl.uniform1i(loc['uHasPoint' + suffix], u.hasPoint);
  gl.uniform3f(loc['uExpWb' + suffix], u.expWb[0], u.expWb[1], u.expWb[2]);
  gl.uniform1f(loc['uBright' + suffix], u.bright);
  gl.uniform1f(loc['uHl' + suffix], u.hl);
  gl.uniform1f(loc['uSh' + suffix], u.sh);
  gl.uniform1f(loc['uContrastNorm' + suffix], u.contrastNorm);
  gl.uniform1f(loc['uFaded' + suffix], u.faded);
  gl.uniform3f(loc['uSplitShadow' + suffix], u.splitShadow[0], u.splitShadow[1], u.splitShadow[2]);
  gl.uniform3f(loc['uSplitHighlight' + suffix], u.splitHighlight[0], u.splitHighlight[1], u.splitHighlight[2]);
  gl.uniform1f(loc['uSat' + suffix], u.sat);
  gl.uniform1f(loc['uVib' + suffix], u.vib);
  gl.uniform1f(loc['uMono' + suffix], u.mono);
}

export function createWebGl2TransitionRenderer(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, COLOR_VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, TX_FRAGMENT_SHADER);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    return null;
  }

  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const posLoc = gl.getAttribLocation(program, 'aPos');

  const makeTex = () => {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return tex;
  };
  const texA = makeTex();
  const texB = makeTex();

  const names = [
    'uTexA', 'uTexB', 'uResolution', 'uTxType', 'uP', 'uEased', 'uDir',
    'uSpinSign', 'uModeVal', 'uInten', 'uZoom', 'uBlur', 'uShake', 'uFreq',
    'uRgbSplit', 'uFeather', 'uFlashCol',
  ];
  for (const s of ['A', 'B']) {
    names.push(
      'uHasPoint' + s, 'uExpWb' + s, 'uBright' + s, 'uHl' + s, 'uSh' + s,
      'uContrastNorm' + s, 'uFaded' + s, 'uSplitShadow' + s, 'uSplitHighlight' + s,
      'uSat' + s, 'uVib' + s, 'uMono' + s,
    );
  }
  const loc = Object.fromEntries(names.map((n) => [n, gl.getUniformLocation(program, n)]));

  return {
    canvas,
    draw({ videoA, videoB, resolvedA, resolvedB, transition, progress, resolution }) {
      if (gl.isContextLost()) return false;
      if (!videoA || !videoB || videoA.readyState < 2 || videoB.readyState < 2 ||
          !videoA.videoWidth || !videoB.videoWidth) {
        return false;
      }
      const w = resolution?.[0] || videoA.videoWidth || 720;
      const h = resolution?.[1] || videoA.videoHeight || 1280;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texA);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoA);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, texB);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, videoB);

      const tx = normalizeTransition(transition);
      const txIdx = TX_TYPE_INDEX[tx.type] ?? 28;
      const eased = evaluateTransitionProgress(progress, tx.easing ?? 'easeInOut');
      const [dx, dy] = directionVector(tx.direction ?? 'left');
      const flashRgb = parseHexRgb01(tx.flashColor ?? '#ffffff');
      const modeNeg = tx.mode === 'out' || tx.mode === 'close' || tx.mode === 'vertical';

      gl.uniform1i(loc.uTexA, 0);
      gl.uniform1i(loc.uTexB, 1);
      gl.uniform2f(loc.uResolution, w, h);
      gl.uniform1i(loc.uTxType, txIdx);
      gl.uniform1f(loc.uP, Math.max(0, Math.min(1, progress)));
      gl.uniform1f(loc.uEased, eased);
      gl.uniform2f(loc.uDir, dx, dy);
      gl.uniform1f(loc.uSpinSign, tx.direction === 'ccw' ? -1 : 1);
      gl.uniform1f(loc.uModeVal, modeNeg ? -1 : 1);
      gl.uniform1f(loc.uInten, (tx.intensity ?? 75) / 100);
      gl.uniform1f(loc.uZoom, tx.zoom ?? 1.85);
      gl.uniform1f(loc.uBlur, (tx.blur ?? 45) / 100);
      gl.uniform1f(loc.uShake, tx.shake ?? 22);
      gl.uniform1f(loc.uFreq, tx.frequency ?? 18);
      gl.uniform1f(loc.uRgbSplit, tx.rgbSplit ?? 16);
      gl.uniform1f(loc.uFeather, (tx.feather ?? 15) / 100);
      gl.uniform3f(loc.uFlashCol, flashRgb[0], flashRgb[1], flashRgb[2]);

      setGradeUniforms(gl, loc, 'A', resolvedA);
      setGradeUniforms(gl, loc, 'B', resolvedB);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    },
    dispose() {
      if (!gl.isContextLost()) {
        gl.deleteTexture(texA);
        gl.deleteTexture(texB);
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
      }
    },
  };
}

/**
 * Lightweight lazy 2D procedural canvas animation demonstrating each transition category
 * on hover/focus/selection without invoking FFmpeg or decoding real video files.
 */
export function drawTransitionThumb2d(canvas, preset, pRaw = 0.5) {
  if (!canvas || typeof canvas.getContext !== 'function') return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const p = Math.max(0, Math.min(1, pRaw));
  const e = evaluateTransitionProgress(p, preset.defaults?.easing ?? 'easeInOut');
  const bell = 4 * p * (1 - p);

  ctx.clearRect(0, 0, w, h);

  // Outgoing "A" sunset orange card & Incoming "B" electric cyan card
  const drawA = (alpha = 1, ox = 0, oy = 0, scale = 1, rot = 0) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2 + ox, h / 2 + oy);
    ctx.rotate(rot);
    ctx.scale(scale, scale);
    const g = ctx.createLinearGradient(-w / 2, -h / 2, w / 2, h / 2);
    g.addColorStop(0, '#c2410c');
    g.addColorStop(1, '#f59e0b');
    ctx.fillStyle = g;
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.font = 'bold 10px system-ui';
    ctx.fillText('A', -w / 2 + 6, h / 2 - 6);
    ctx.restore();
  };

  const drawB = (alpha = 1, ox = 0, oy = 0, scale = 1, rot = 0) => {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(w / 2 + ox, h / 2 + oy);
    ctx.rotate(rot);
    ctx.scale(scale, scale);
    const g = ctx.createLinearGradient(-w / 2, -h / 2, w / 2, h / 2);
    g.addColorStop(0, '#0284c7');
    g.addColorStop(1, '#2dd4bf');
    ctx.fillStyle = g;
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.fillStyle = 'rgba(255,255,255,0.9)';
    ctx.font = 'bold 10px system-ui';
    ctx.fillText('B', w / 2 - 14, h / 2 - 6);
    ctx.restore();
  };

  const id = preset.id;
  if (id === 'dip_to_black' || id === 'black_flash') {
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, w, h);
    if (p < 0.5) drawA(1 - e * 2);
    else drawB(e * 2 - 1);
  } else if (id === 'dip_to_white' || id === 'white_flash') {
    if (p < 0.5) drawA(1);
    else drawB(1);
    ctx.fillStyle = `rgba(255,255,255,${(0.85 * bell).toFixed(2)})`;
    ctx.fillRect(0, 0, w, h);
  } else if (id === 'smooth_zoom' || id === 'punch_zoom' || id === 'radial_blur_zoom' || id === 'flash_zoom' || id === 'warp_zoom' || id === 'spin_zoom') {
    const s = 1 + 0.55 * bell;
    const r = id === 'spin_zoom' ? 0.65 * bell : 0;
    if (p < 0.5) drawA(1, 0, 0, s, r);
    else drawB(1, 0, 0, s, -r);
    if (id === 'flash_zoom') {
      ctx.fillStyle = `rgba(255,255,255,${(0.6 * bell).toFixed(2)})`;
      ctx.fillRect(0, 0, w, h);
    }
  } else if (id === 'smooth_slide' || id === 'warp_slide' || id === 'whip_pan' || id === 'elastic_push') {
    drawA(1, -e * w, 0);
    drawB(1, (1 - e) * w, 0);
  } else if (id === 'smooth_spin') {
    if (p < 0.5) drawA(1, 0, 0, 1 + 0.2 * bell, p * Math.PI);
    else drawB(1, 0, 0, 1 + 0.2 * bell, (p - 1) * Math.PI);
  } else if (id === 'rgb_split' || id === 'rgb_flash' || id === 'digital_glitch' || id === 'glitch_zoom') {
    if (p < 0.5) drawA(1);
    else drawB(1);
    const sep = Math.round(5 * bell);
    ctx.fillStyle = 'rgba(239,68,68,0.45)';
    ctx.fillRect(4 - sep, 6, w - 12, 6);
    ctx.fillStyle = 'rgba(56,189,248,0.45)';
    ctx.fillRect(4 + sep, h - 14, w - 12, 6);
  } else if (id === 'camera_shake' || id === 'shake_flash') {
    const sx = Math.sin(p * 24) * 4 * bell;
    const sy = Math.cos(p * 19) * 3 * bell;
    if (p < 0.5) drawA(1, sx, sy, 1.1);
    else drawB(1, sx, sy, 1.1);
    if (id === 'shake_flash') {
      ctx.fillStyle = `rgba(255,255,255,${(0.55 * bell).toFixed(2)})`;
      ctx.fillRect(0, 0, w, h);
    }
  } else if (id === 'directional_wipe' || id === 'soft_edge_reveal') {
    drawA(1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w * e, h);
    ctx.clip();
    drawB(1);
    ctx.restore();
  } else if (id === 'diagonal_mask') {
    drawA(1);
    ctx.save();
    ctx.beginPath();
    const k = e * (w + h);
    ctx.moveTo(0, 0);
    ctx.lineTo(k, 0);
    ctx.lineTo(0, k);
    ctx.closePath();
    ctx.clip();
    drawB(1);
    ctx.restore();
  } else if (id === 'circle_reveal') {
    drawA(1);
    ctx.save();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, Math.hypot(w / 2, h / 2) * e, 0, Math.PI * 2);
    ctx.clip();
    drawB(1);
    ctx.restore();
  } else if (id === 'split_reveal') {
    drawA(1);
    ctx.save();
    ctx.beginPath();
    const band = w * e;
    ctx.rect((w - band) / 2, 0, band, h);
    ctx.clip();
    drawB(1);
    ctx.restore();
  } else if (id === 'film_burn' || id === 'light_leak' || id === 'lens_flare_sweep') {
    drawA(1);
    drawB(e);
    const glow = ctx.createRadialGradient(w * p, h * 0.45, 2, w * p, h * 0.45, w * 0.55);
    glow.addColorStop(0, 'rgba(255,180,80,0.9)');
    glow.addColorStop(1, 'rgba(255,100,20,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
  } else {
    drawA(1);
    drawB(e);
  }
}
