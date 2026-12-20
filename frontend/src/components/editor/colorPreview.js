/**
 * Real-time WebGL2 video color grading renderer, CSS fallback filter generator,
 * and procedural preset thumbnail renderer for the Editor preview & gallery.
 *
 * Clean-room GLSL / Canvas adaptation aligned with shared/edl/color.mjs
 * (FilmCraft-derived tone, lift_scale anti-speck, split-tone, vibrance math;
 * https://github.com/storytold/filmcraft, MIT OR Apache-2.0,
 * commit 8a88f5472f02d365dba664c569a45f097b02187f).
 */
import {
  COLOR_PRESET_MAP,
  applyGradeToRgbaBuffer,
  clampNumber,
  hasNonZeroPointColor,
  resolveSharpenAmount,
  resolveVignetteParams,
} from '../../../../shared/edl/color.mjs';

export const COLOR_VERTEX_SHADER = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

export const GLSL_COLOR_HELPERS = `
vec3 srgbToLinear(vec3 c) {
  vec3 x = clamp(c, 0.0, 1.0);
  vec3 low = x / 12.92;
  vec3 high = pow((x + 0.055) / 1.055, vec3(2.4));
  return mix(high, low, lessThanEqual(x, vec3(0.04045)));
}

vec3 linearToSrgb(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  vec3 low = x * 12.92;
  vec3 high = 1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055;
  return clamp(mix(high, low, lessThanEqual(x, vec3(0.0031308))), 0.0, 1.0);
}

float luma709(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 applyBright(vec3 q, float lift) {
  if (abs(lift) <= 1e-6) return q;
  if (lift >= 0.0) return clamp(q + lift * (1.0 - 0.35 * q), 0.0, 1.0);
  return clamp(q + lift * (0.65 + 0.35 * q), 0.0, 1.0);
}

vec3 smoothstepContrast(vec3 q, float cn) {
  float k = clamp(1.0 + cn, 0.0, 2.0);
  if (abs(k - 1.0) <= 1e-6) return q;
  if (k >= 1.0) {
    vec3 x = clamp(q, 0.0, 1.0);
    vec3 s = x * x * (3.0 - 2.0 * x);
    return x + (s - x) * (k - 1.0);
  }
  return clamp(0.5 + (q - 0.5) * k, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uTexelSize;
uniform vec2 uResolution;
uniform int uHasPoint;
uniform vec3 uExpWb;
uniform float uBright;
uniform float uHl;
uniform float uSh;
uniform float uContrastNorm;
uniform float uFaded;
uniform vec3 uSplitShadow;
uniform vec3 uSplitHighlight;
uniform float uSat;
uniform float uVib;
uniform float uMono;
uniform float uSharpen;
uniform float uVigAngle;
uniform float uVigMode;

${GLSL_COLOR_HELPERS}

vec3 gradePoint(vec3 rgb) {
  vec3 q = clamp(rgb, 0.0, 1.0);
  if (uHasPoint == 0) return q;

  // 1. Linear Exposure + White Balance
  vec3 lin = srgbToLinear(q) * uExpWb;
  q = linearToSrgb(lin);

  // 2. Perceptual Brightness
  q = applyBright(q, uBright);

  // 3. Highlights & Shadows (FilmCraft anti-speck lift_scale)
  if (abs(uHl) > 1e-6 || abs(uSh) > 1e-6) {
    float l = clamp(luma709(q), 0.0, 1.0);
    float ws = pow(1.0 - l, 3.0);
    float whl = pow(l, 3.0);
    float nl = max(0.0, l + uSh * 0.35 * ws + uHl * 0.35 * whl);
    float k = l > 1e-5 ? min(nl / l, 1.0 + max(nl - l, 0.0) / 0.02) : 1.0;
    float add = nl - max(l, 0.0) * k;
    q = clamp(q * k + add, 0.0, 1.0);
  }

  // 4. Smoothstep Contrast
  q = smoothstepContrast(q, uContrastNorm);

  // 5. Faded Matte + Split Tone
  if (uFaded > 1e-6) {
    q = clamp(q * (1.0 - 0.25 * uFaded) + 0.12 * uFaded, 0.0, 1.0);
  }
  float l2 = clamp(luma709(q), 0.0, 1.0);
  q = clamp(q + (uSplitShadow - 0.5) * 0.3 * (1.0 - l2) + (uSplitHighlight - 0.5) * 0.3 * l2, 0.0, 1.0);

  // 6. Vibrance + Uniform Saturation + Monochrome
  if (abs(uSat - 1.0) > 1e-6 || abs(uVib) > 1e-6 || uMono > 1e-6) {
    float l3 = clamp(luma709(q), 0.0, 1.0);
    float maxC = max(q.r, max(q.g, q.b));
    float minC = min(q.r, min(q.g, q.b));
    float curSat = clamp(maxC - minC, 0.0, 1.0);
    float chromaGain = max(0.0, uSat + uVib * (1.0 - curSat) * 0.9);
    q = clamp(vec3(l3) + (q - vec3(l3)) * chromaGain, 0.0, 1.0);
    if (uMono > 1e-6) {
      float lum = clamp(luma709(q), 0.0, 1.0);
      q = mix(q, vec3(lum), uMono);
    }
  }

  return q;
}

void main() {
  vec4 centerTex = texture(uTex, vUv);
  vec3 color = centerTex.rgb;

  if (uSharpen > 1e-6) {
    vec3 nL = texture(uTex, vUv - vec2(uTexelSize.x, 0.0)).rgb;
    vec3 nR = texture(uTex, vUv + vec2(uTexelSize.x, 0.0)).rgb;
    vec3 nU = texture(uTex, vUv - vec2(0.0, uTexelSize.y)).rgb;
    vec3 nD = texture(uTex, vUv + vec2(0.0, uTexelSize.y)).rgb;
    float cLum = luma709(color);
    float avgLum = (luma709(nL) + luma709(nR) + luma709(nU) + luma709(nD)) * 0.25;
    color = clamp(color + uSharpen * 0.45 * (cLum - avgLum), 0.0, 1.0);
  }

  color = gradePoint(color);

  if (uVigAngle > 1e-6) {
    vec2 delta = (vUv - 0.5) * uResolution;
    float dmax = max(length(uResolution * 0.5), 1.0);
    float d = length(delta) / dmax;
    float c = cos(min(1.56, uVigAngle * d));
    float atten = c * c * c * c;
    if (uVigMode > 0.0) {
      color *= atten;
    } else {
      color = clamp(color / max(0.2, atten), 0.0, 1.0);
    }
  }

  fragColor = vec4(color, centerTex.a);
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

export function buildShaderUniforms(resolved) {
  const expStops = resolved.exposure ?? 0;
  const temp = (resolved.temperature ?? 0) / 100;
  const tint = (resolved.tint ?? 0) / 100;
  const expGain = 2 ** expStops;
  const gainR = clampNumber(1 + 0.35 * temp + 0.08 * tint, 0.5, 1.5) * expGain;
  const gainG = clampNumber(1 - 0.30 * tint, 0.5, 1.5) * expGain;
  const gainB = clampNumber(1 - 0.35 * temp + 0.08 * tint, 0.5, 1.5) * expGain;
  const contrastNorm = clampNumber((resolved.contrast ?? 0) / 100 + (resolved.curveS ?? 0) * 0.45, -1, 1);
  const vig = resolveVignetteParams(resolved.vignette);
  return {
    hasPoint: hasNonZeroPointColor(resolved) ? 1 : 0,
    expWb: [gainR, gainG, gainB],
    bright: ((resolved.brightness ?? 0) / 100) * 0.28,
    hl: (resolved.highlights ?? 0) / 100,
    sh: (resolved.shadows ?? 0) / 100,
    contrastNorm,
    faded: resolved.faded ?? 0,
    splitShadow: resolved.splitShadow ?? [0.5, 0.5, 0.5],
    splitHighlight: resolved.splitHighlight ?? [0.5, 0.5, 0.5],
    sat: 1 + (resolved.saturation ?? 0) / 100,
    vib: (resolved.vibrance ?? 0) / 100,
    mono: resolved.monochrome ?? 0,
    sharpen: resolveSharpenAmount(resolved.sharpen),
    vigAngle: vig ? vig.angle : 0,
    vigMode: vig ? (vig.mode === 'forward' ? 1 : -1) : 0,
  };
}

export function createWebGl2ColorRenderer(canvas) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;

  const vs = compileShader(gl, gl.VERTEX_SHADER, COLOR_VERTEX_SHADER);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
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
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW,
  );
  const posLoc = gl.getAttribLocation(program, 'aPos');
  gl.enableVertexAttribArray(posLoc);
  gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

  const loc = {};
  for (const name of [
    'uTex', 'uTexelSize', 'uResolution', 'uHasPoint', 'uExpWb', 'uBright',
    'uHl', 'uSh', 'uContrastNorm', 'uFaded', 'uSplitShadow', 'uSplitHighlight',
    'uSat', 'uVib', 'uMono', 'uSharpen', 'uVigAngle', 'uVigMode',
  ]) {
    loc[name] = gl.getUniformLocation(program, name);
  }

  return {
    canvas,
    draw(video, resolved) {
      if (gl.isContextLost()) return false;
      if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return false;
      const w = video.videoWidth;
      const h = video.videoHeight;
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
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);

      const u = buildShaderUniforms(resolved);
      gl.uniform1i(loc.uTex, 0);
      gl.uniform2f(loc.uTexelSize, 1 / w, 1 / h);
      gl.uniform2f(loc.uResolution, w, h);
      gl.uniform1i(loc.uHasPoint, u.hasPoint);
      gl.uniform3f(loc.uExpWb, u.expWb[0], u.expWb[1], u.expWb[2]);
      gl.uniform1f(loc.uBright, u.bright);
      gl.uniform1f(loc.uHl, u.hl);
      gl.uniform1f(loc.uSh, u.sh);
      gl.uniform1f(loc.uContrastNorm, u.contrastNorm);
      gl.uniform1f(loc.uFaded, u.faded);
      gl.uniform3f(loc.uSplitShadow, u.splitShadow[0], u.splitShadow[1], u.splitShadow[2]);
      gl.uniform3f(loc.uSplitHighlight, u.splitHighlight[0], u.splitHighlight[1], u.splitHighlight[2]);
      gl.uniform1f(loc.uSat, u.sat);
      gl.uniform1f(loc.uVib, u.vib);
      gl.uniform1f(loc.uMono, u.mono);
      gl.uniform1f(loc.uSharpen, u.sharpen);
      gl.uniform1f(loc.uVigAngle, u.vigAngle);
      gl.uniform1f(loc.uVigMode, u.vigMode);

      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return true;
    },
    dispose() {
      if (!gl.isContextLost()) {
        gl.deleteTexture(texture);
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
      }
    },
  };
}

export function buildCssFilterFallback(resolved) {
  if (!resolved) return undefined;
  const bright = Math.max(0.1, (2 ** (resolved.exposure ?? 0)) * (1 + ((resolved.brightness ?? 0) / 100) * 0.45));
  const contrast = Math.max(0.1, 1 + ((resolved.contrast ?? 0) / 100) * 0.75);
  const saturate = Math.max(0, 1 + (resolved.saturation ?? 0) / 100 + ((resolved.vibrance ?? 0) / 100) * 0.45);
  const sepia = clampNumber(Math.max(0, (resolved.temperature ?? 0) / 220), 0, 0.55);
  const hueRotate = Math.round(((resolved.tint ?? 0) / 100) * 28 + (resolved.temperature < 0 ? (resolved.temperature / 100) * 22 : 0));
  const grayscale = clampNumber(resolved.monochrome ?? 0, 0, 1);
  return `brightness(${bright.toFixed(3)}) contrast(${contrast.toFixed(3)}) saturate(${saturate.toFixed(3)}) sepia(${sepia.toFixed(3)}) hue-rotate(${hueRotate}deg) grayscale(${grayscale.toFixed(3)})`;
}

let baseSampleBuffer = null;
const thumbnailCache = new Map();

function buildSampleSceneRgba(width, height) {
  if (baseSampleBuffer && baseSampleBuffer.width === width && baseSampleBuffer.height === height) {
    return baseSampleBuffer.data;
  }
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    const ny = y / Math.max(1, height - 1);
    for (let x = 0; x < width; x++) {
      const nx = x / Math.max(1, width - 1);
      const idx = (y * width + x) * 4;
      let r, g, b;
      if (ny < 0.55) {
        // Warm tropical sunset sky fading to dusk cyan
        const t = ny / 0.55;
        r = 35 + 185 * t * (1 - 0.35 * nx);
        g = 85 + 95 * t;
        b = 195 - 75 * t + 35 * nx;
        const sunDist = Math.hypot(nx - 0.72, ny - 0.32);
        if (sunDist < 0.18) {
          const glow = 1 - sunDist / 0.18;
          r = Math.min(255, r + 90 * glow);
          g = Math.min(255, g + 80 * glow);
          b = Math.min(255, b + 35 * glow);
        }
      } else {
        // Silhouette skyline + asphalt street & neon accent strip
        const t = (ny - 0.55) / 0.45;
        r = 28 + 38 * t;
        g = 34 + 32 * t;
        b = 52 + 48 * t;
        if (nx > 0.18 && nx < 0.42 && ny > 0.62 && ny < 0.86) {
          // Warm skin/car panel accent
          r = 212; g = 148; b = 112;
        } else if (nx > 0.58 && nx < 0.88 && ny > 0.68 && ny < 0.82) {
          // Neon teal/aqua sign accent
          r = 38; g = 212; b = 198;
        }
      }
      data[idx] = Math.round(clampNumber(r, 0, 255));
      data[idx + 1] = Math.round(clampNumber(g, 0, 255));
      data[idx + 2] = Math.round(clampNumber(b, 0, 255));
      data[idx + 3] = 255;
    }
  }
  baseSampleBuffer = { width, height, data };
  return data;
}

export function renderColorThumbnailDataUrl(presetId, { width = 56, height = 36 } = {}) {
  if (typeof document === 'undefined' || !COLOR_PRESET_MAP.has(presetId)) return '';
  const key = `${presetId}:${width}x${height}`;
  if (thumbnailCache.has(key)) return thumbnailCache.get(key);
  const src = buildSampleSceneRgba(width, height);
  const graded = applyGradeToRgbaBuffer(src, width, height, { preset: presetId, intensity: 100 });
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext?.('2d');
  if (!ctx) return '';
  const img = typeof ImageData === 'function'
    ? new ImageData(graded, width, height)
    : (() => {
      const created = ctx.createImageData(width, height);
      created.data.set(graded);
      return created;
    })();
  ctx.putImageData(img, 0, 0);
  const url = canvas.toDataURL('image/png');
  thumbnailCache.set(key, url);
  return url;
}
