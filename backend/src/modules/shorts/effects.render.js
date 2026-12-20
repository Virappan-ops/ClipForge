/**
 * FFmpeg filtergraph builder for Phase 1D-C procedural video effects.
 * Converts validated effect track items into bounded native FFmpeg filter chains
 * and deterministic clamped expressions (zero user-supplied expression strings).
 *
 * Clean-room FFmpeg adaptation of FilmCraft VFX algorithms
 * (https://github.com/storytold/filmcraft, MIT OR Apache-2.0,
 * Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 301848aedade37d73e4670983d2c5a3c2a450417).
 */
import {
  EFFECT_PRESET_MAP,
  HARD_MAX_FLASH_HZ,
  MAX_SAFE_FLASH_HZ,
  defaultEffectParams,
  hexToRgbNorm,
} from '../../../../shared/edl/effects.mjs';

const f = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v)) throw new Error('Invalid numeric effect parameter');
  const trimmed = v.toFixed(4).replace(/\.?0+$/, '');
  return trimmed === '-0' ? '0' : trimmed;
};

function esc(expr) {
  return String(expr).replace(/,/g, '\\,');
}

function easeExpr(uExpr, ease = 'linear') {
  const u = `clip(${uExpr},0,1)`;
  if (ease === 'easeIn') return `pow(${u},2)`;
  if (ease === 'easeOut') return `(1-pow(1-${u},2))`;
  if (ease === 'easeInOut') return `if(lt(${u},0.5),2*pow(${u},2),1-pow(-2*${u}+2,2)/2)`;
  return u;
}

function paramExpr(baseVal, frames, tExpr = 'T') {
  if (!Array.isArray(frames) || frames.length === 0) return f(baseVal);
  if (frames.length === 1) return f(frames[0].v);
  let expr = f(frames.at(-1).v);
  for (let i = frames.length - 2; i >= 0; i--) {
    const a = frames[i];
    const b = frames[i + 1];
    const span = Math.max(1e-5, b.t - a.t);
    const u = `(${tExpr}-${f(a.t)})/${f(span)}`;
    const e = easeExpr(u, a.ease || 'linear');
    const seg = `(${f(a.v)}+${f(b.v - a.v)}*${e})`;
    expr = `if(lte(${tExpr},${f(b.t)}),${seg},${expr})`;
  }
  return `if(lte(${tExpr},${f(frames[0].t)}),${f(frames[0].v)},${expr})`;
}

function envelopeExpr(item, dur, tExpr = 'T') {
  const p = item.params ?? {};
  const fadeIn = Math.max(0, Math.min(dur, p.fadeIn ?? 0.15));
  const fadeOut = Math.max(0, Math.min(dur - fadeIn, p.fadeOut ?? 0.15));
  let env = '1';
  if (fadeIn > 1e-4) {
    const inE = easeExpr(`${tExpr}/${f(fadeIn)}`, p.easeIn || 'easeOut');
    env = `if(lt(${tExpr},${f(fadeIn)}),${inE},${env})`;
  }
  if (fadeOut > 1e-4) {
    const outStart = dur - fadeOut;
    const outE = easeExpr(`(${f(dur)}-${tExpr})/${f(fadeOut)}`, p.easeOut || 'easeIn');
    env = `(${env})*if(gt(${tExpr},${f(outStart)}),${outE},1)`;
  }
  return `clip(${env},0,1)`;
}

function strengthExpr(item, defaults, dur, tExpr) {
  const p = item.params ?? {};
  const kfs = item.keyframes ?? {};
  const intE = paramExpr(p.intensity ?? defaults.intensity ?? 75, kfs.intensity, tExpr);
  const blE = paramExpr(p.blend ?? defaults.blend ?? 100, kfs.blend, tExpr);
  const env = envelopeExpr(item, dur, tExpr);
  return `clip(((${intE})/100)*((${blE})/100)*(${env}),0,1)`;
}

function isStaticallyZero(item, defaults) {
  const p = item.params ?? {};
  const kfs = item.keyframes ?? {};
  const hasIntKf = Array.isArray(kfs.intensity) && kfs.intensity.length > 0;
  const hasBlKf = Array.isArray(kfs.blend) && kfs.blend.length > 0;
  const intVal = p.intensity ?? defaults.intensity ?? 75;
  const blVal = p.blend ?? defaults.blend ?? 100;
  return (!hasIntKf && intVal <= 1e-4) || (!hasBlKf && blVal <= 1e-4);
}

function phaseExpr(item, defaults, tVar = 'T') {
  const p = item.params ?? {};
  const speed = p.speed ?? defaults.speed ?? 1;
  const offset = Math.max(0, item.phaseOffset ?? 0);
  return `((${f(offset)}+${tVar})*${f(speed)})`;
}

function cappedHz(item, defaults) {
  const p = item.params ?? {};
  const speed = p.speed ?? defaults.speed ?? 1;
  const freq = p.frequency ?? defaults.frequency ?? 2.0;
  const raw = Math.min(HARD_MAX_FLASH_HZ, Math.max(0.1, freq * speed));
  return Math.min(MAX_SAFE_FLASH_HZ, raw);
}

function sampleRgbGeq(rxExpr, ryExpr, gxExpr, gyExpr, bxExpr, byExpr) {
  return `format=rgb24,geq=r='${esc(`r(clip(${rxExpr},0,W-1),clip(${ryExpr},0,H-1))`)}':g='${esc(`g(clip(${gxExpr},0,W-1),clip(${gyExpr},0,H-1))`)}':b='${esc(`b(clip(${bxExpr},0,W-1),clip(${byExpr},0,H-1))`)}'`;
}

function tintGeqMix(tr, tg, tb, mixExpr) {
  const m = `clip(${mixExpr},0,1)`;
  const r255 = f(tr * 255), g255 = f(tg * 255), b255 = f(tb * 255);
  return `format=rgb24,geq=r='${esc(`r(X,Y)*(1-${m})+${r255}*(${m})`)}':g='${esc(`g(X,Y)*(1-${m})+${g255}*(${m})`)}':b='${esc(`b(X,Y)*(1-${m})+${b255}*(${m})`)}'`;
}

/**
 * Compile one effect branch `[inPad] -> <filter chain> -> [outPad]` inside its trimmed [0, dur] local time.
 */
function compileEffectBranch(inPad, outPad, item, dur, width, height, uid) {
  const preset = EFFECT_PRESET_MAP.get(item.type);
  const defaults = defaultEffectParams(item.type);
  const p = { ...defaults, ...(item.params ?? {}) };
  const ph = phaseExpr(item, defaults, 'T');
  const phL = phaseExpr(item, defaults, 't');
  const minDim = Math.max(64, Math.min(width, height));
  const [tr, tg, tb] = hexToRgbNorm(p.flashColor);
  const kfs = item.keyframes ?? {};
  const ampE = paramExpr(p.amplitude ?? 14, kfs.amplitude, 'T');
  const ampEL = paramExpr(p.amplitude ?? 14, kfs.amplitude, 't');
  const zoomE = paramExpr(p.zoom ?? 1.15, kfs.zoom, 'T');
  const rgbE = paramExpr(p.rgbOffset ?? 8, kfs.rgbOffset, 'T');
  const threshE = paramExpr(p.threshold ?? 52, kfs.threshold, 'T');
  const fallE = paramExpr(p.falloff ?? 40, kfs.falloff, 'T');
  const flashE = paramExpr(p.flashIntensity ?? 65, kfs.flashIntensity, 'T');
  const colE = paramExpr(p.colorize ?? 75, kfs.colorize, 'T');

  const safeOverscan = (maxAmpPx, extraScale = 1) => {
    const factor = Math.max(1.01, extraScale * (1 + (2.4 * Math.min(60, maxAmpPx)) / minDim));
    return f(factor);
  };

  switch (item.type) {
    // --- 1. Impact & Flash ---
    case 'vibration_flash': {
      // Flagship: borderless multi-harmonic shake + motion smear + RGB separation + flash peak
      const maxAmp = Math.max(8, p.amplitude ?? 18);
      const scaleF = safeOverscan(maxAmp, 1.02);
      const hz = cappedHz(item, defaults);
      const dxExpr = `(${ampEL})*sin(6.2832*${f(hz)}*${phL})`;
      const dyExpr = `(${ampEL})*0.75*cos(8.4823*${f(hz)}*${phL}+0.6)`;
      const rgbShiftPx = Math.max(0, Math.round(p.rgbOffset ?? 7));
      const smear = Math.max(1, Math.min(18, Math.round((p.radius ?? 18) * 0.4)));
      const flashWave = `pow(clip(sin(3.1416*${f(hz)}*${ph}),0,1),3)*((${flashE})/100)*0.75`;
      const chain = [
        `scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear`,
        `crop=w=${width}:h=${height}:x='${esc(`min(max((iw-${width})/2+${dxExpr},0),iw-${width})`)}':y='${esc(`min(max((ih-${height})/2+${dyExpr},0),ih-${height})`)}'`,
        ...(smear > 1 ? [`dblur=angle=0:radius=${smear}`] : []),
        ...(rgbShiftPx > 0 ? [`rgbashift=rh=${rgbShiftPx}:bh=${-rgbShiftPx}:edge=smear`] : []),
        tintGeqMix(tr, tg, tb, flashWave),
        `format=yuv420p`,
      ].join(',');
      return `${inPad}${chain}${outPad}`;
    }

    case 'impact_flash': {
      const maxZ = Math.max(1.05, Math.min(2.0, p.zoom ?? 1.18));
      const zStep = `1+(${f(maxZ - 1)})*exp(-5*T/${f(Math.max(0.1, dur))})`;
      const flashWave = `clip(((${flashE})/100)*0.85*exp(-6*T/${f(Math.max(0.1, dur))}),0,1)`;
      const sx = `clip(W/2+(X-W/2)/(${zStep}),0,W-1)`;
      const sy = `clip(H/2+(Y-H/2)/(${zStep}),0,H-1)`;
      const ch = (g, c) => `clip(${g}(${sx},${sy})*(1-${flashWave})+${f(c * 255)}*(${flashWave}),0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r', tr))}':g='${esc(ch('g', tg))}':b='${esc(ch('b', tb))}',format=yuv420p${outPad}`;
    }

    case 'strobe_flash': {
      const hz = cappedHz(item, defaults);
      const pulse = `pow(clip(sin(3.1416*${f(hz)}*${ph}),0,1),4)*((${flashE})/100)*0.72`;
      return `${inPad}${tintGeqMix(tr, tg, tb, pulse)},format=yuv420p${outPad}`;
    }

    case 'rgb_flash': {
      const hz = cappedHz(item, defaults);
      const off = Math.max(2, Math.round(p.rgbOffset ?? 14));
      const pulse = `pow(clip(sin(3.1416*${f(hz)}*${ph}),0,1),3)*((${flashE})/100)*0.65`;
      return `${inPad}rgbashift=rh=${off}:bh=${-off}:gv=${Math.round(off / 2)}:edge=smear,${tintGeqMix(1, 0.92, 0.98, pulse)},format=yuv420p${outPad}`;
    }

    case 'beat_pulse': {
      const hz = cappedHz(item, defaults);
      const pulse = `pow(clip(sin(3.1416*${f(hz)}*${ph}),0,1),3)`;
      const zExpr = `1+((${zoomE})-1)*${pulse}`;
      const fPulse = `clip(${pulse}*((${flashE})/100)*0.45,0,1)`;
      const sx = `clip(W/2+(X-W/2)/(${zExpr}),0,W-1)`;
      const sy = `clip(H/2+(Y-H/2)/(${zExpr}),0,H-1)`;
      const ch = (g) => `clip(${g}(${sx},${sy})*(1-${fPulse})+255*(${fPulse}),0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r'))}':g='${esc(ch('g'))}':b='${esc(ch('b'))}',format=yuv420p${outPad}`;
    }

    case 'electric_flash': {
      const hz = cappedHz(item, defaults);
      const scaleF = safeOverscan(p.amplitude ?? 10);
      const dx = `(${ampEL})*sin(18*${phL})`;
      const off = Math.max(2, Math.round(p.rgbOffset ?? 9));
      const pulse = `pow(clip(cos(3.1416*${f(hz)}*${ph}),0,1),4)*((${flashE})/100)*0.8`;
      return `${inPad}scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear,crop=${width}:${height}:x='${esc(`min(max((iw-${width})/2+${dx},0),iw-${width})`)}':y='(ih-${height})/2',rgbashift=rh=${-off}:bh=${off}:edge=smear,${tintGeqMix(tr, tg, tb, pulse)},format=yuv420p${outPad}`;
    }

    // --- 2. Color & Stylization ---
    case 'colorize_bw': {
      // Flagship: monochrome luma + tint duotone + static or animated monochrome-to-color mix
      const luma = `(0.2126*r(X,Y)+0.7152*g(X,Y)+0.0722*b(X,Y))`;
      const tintAmt = `((${colE})/100)`;
      const animatedMode = (p.tintMode ?? 'animated') === 'animated';
      const origMix = animatedMode
        ? `(0.45*(0.5+0.5*sin(3.1416*${ph})))`
        : '0';
      const chan = (cNorm, getter) => {
        const tinted = `(${luma}*(1-${tintAmt}+${tintAmt}*${f(0.35 + 0.95 * cNorm)}))`;
        return `clip((${tinted})*(1-${origMix})+${getter}(X,Y)*(${origMix}),0,255)`;
      };
      const geq = `format=rgb24,geq=r='${esc(chan(tr, 'r'))}':g='${esc(chan(tg, 'g'))}':b='${esc(chan(tb, 'b'))}',format=yuv420p`;
      return `${inPad}${geq}${outPad}`;
    }

    case 'rgb_split': {
      const off = Math.max(1, Math.round(p.rgbOffset ?? 14));
      const dir = p.direction ?? 'horizontal';
      const rh = dir === 'vertical' ? 0 : off;
      const rv = dir === 'horizontal' ? 0 : off;
      const bh = dir === 'vertical' ? 0 : -off;
      const bv = dir === 'horizontal' ? 0 : -off;
      return `${inPad}rgbashift=rh=${rh}:rv=${rv}:bh=${bh}:bv=${bv}:edge=smear,format=yuv420p${outPad}`;
    }

    case 'chromatic_aberration': {
      const kBase = `(0.0007*(${rgbE})*(0.35+(${fallE})/100))`;
      const distSq = `((pow(X-W/2,2)+pow(Y-H/2,2))/max(1,pow(W/2,2)+pow(H/2,2)))`;
      const shiftK = `(${kBase}*${distSq})`;
      const rx = `W/2+(X-W/2)*(1+${shiftK})`;
      const ry = `H/2+(Y-H/2)*(1+${shiftK})`;
      const bx = `W/2+(X-W/2)*(1-${shiftK})`;
      const by = `H/2+(Y-H/2)*(1-${shiftK})`;
      return `${inPad}${sampleRgbGeq(rx, ry, 'X', 'Y', bx, by)},format=yuv420p${outPad}`;
    }

    case 'color_cycle': {
      const freq = Math.max(0.25, p.frequency ?? 1);
      return `${inPad}hue=h='${esc(`360*${f(freq)}*${phL}`)}',format=yuv420p${outPad}`;
    }

    case 'negative_flash': {
      const hz = cappedHz(item, defaults);
      const pulse = `pow(clip(sin(3.1416*${f(hz)}*${ph}),0,1),5)`;
      const ch = (g) => `${g}(X,Y)*(1-${pulse})+(255-${g}(X,Y))*(${pulse})`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r'))}':g='${esc(ch('g'))}':b='${esc(ch('b'))}',format=yuv420p${outPad}`;
    }

    case 'posterize': {
      const dist = p.distortion ?? 55;
      const levels = Math.max(2, Math.round(10 - (dist / 100) * 7.5));
      const ch = (g) => `clip(floor(${g}(X,Y)*${levels - 1}/255+0.5)*255/${levels - 1},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r'))}':g='${esc(ch('g'))}':b='${esc(ch('b'))}',format=yuv420p${outPad}`;
    }

    // --- 3. Blur & Dreamy ---
    case 'halo_blur': {
      // Flagship: highlight extraction -> soft glow -> radial center detail preservation -> screen glow
      const b0 = `hb0_${uid}`, b1 = `hb1_${uid}`, bhi = `hbhi_${uid}`, bm = `hbm_${uid}`;
      const rad = Math.max(2, Math.min(36, Math.round((p.radius ?? 22) * 0.7)));
      const thNorm = `clip((${threshE})/100,0.15,0.9)`;
      const fallFrac = Math.max(0.15, (p.falloff ?? 45) / 100);
      const luma = `(0.2126*r(X,Y)+0.7152*g(X,Y)+0.0722*b(X,Y))/255`;
      const radDist = `sqrt(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2))`;
      const mask = `clip((${radDist}-${f(0.25 * (1 - fallFrac))})/${f(0.55 + 0.35 * fallFrac)},0.35,1)`;
      const hiExtract = (g) => `clip((${g}(X,Y)*clip((${luma}-(${thNorm}))/max(0.08,1-(${thNorm})),0,1))*1.4*${mask},0,255)`;
      return [
        `${inPad}split[${b0}][${b1}]`,
        `[${b1}]format=rgb24,geq=r='${esc(hiExtract('r'))}':g='${esc(hiExtract('g'))}':b='${esc(hiExtract('b'))}',gblur=sigma=${rad},format=yuv420p[${bhi}]`,
        `[${b0}][${bhi}]blend=all_mode=screen:all_opacity=0.85[${bm}]`,
        `[${bm}]format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'motion_blur': {
      const rad = Math.max(2, Math.min(32, Math.round(p.radius ?? 20)));
      const dir = p.direction ?? 'horizontal';
      const angle = dir === 'vertical' ? 90 : dir === 'diagonal' ? 45 : 0;
      return `${inPad}dblur=angle=${angle}:radius=${rad},format=yuv420p${outPad}`;
    }

    case 'radial_blur': {
      const k = f(Math.max(0.005, Math.min(0.12, ((p.radius ?? 18) / 60) * 0.08)));
      const weight = `clip(0.25+0.75*(${fallE})/100*sqrt(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2)),0,1)`;
      const tap = (g, s) => `${g}(clip(W/2+(X-W/2)*(1-${f(s)}*${k}*${weight}),0,W-1),clip(H/2+(Y-H/2)*(1-${f(s)}*${k}*${weight}),0,H-1))`;
      const blurCh = (g) => `(${g}(X,Y)+${tap(g, 0.35)}+${tap(g, 0.7)}+${tap(g, 1.05)}+${tap(g, 1.4)})/5`;
      return `${inPad}format=rgb24,geq=r='${esc(blurCh('r'))}':g='${esc(blurCh('g'))}':b='${esc(blurCh('b'))}',format=yuv420p${outPad}`;
    }

    case 'gaussian_blur': {
      const sigma = f(Math.max(0.5, (p.radius ?? 16) * 0.55));
      return `${inPad}gblur=sigma=${sigma},format=yuv420p${outPad}`;
    }

    case 'dreamy_blur': {
      const a = `dr0_${uid}`, b = `dr1_${uid}`, gl = `drg_${uid}`;
      const sigma = f(Math.max(2, (p.radius ?? 20) * 0.65));
      return [
        `${inPad}split[${a}][${b}]`,
        `[${b}]eq=brightness=0.06:saturation=1.28,gblur=sigma=${sigma}[${gl}]`,
        `[${a}][${gl}]blend=all_mode=screen:all_opacity=0.68,format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'directional_blur': {
      const rad = Math.max(2, Math.min(36, Math.round(p.radius ?? 22)));
      const angle = ((p.rotation ?? 30) + 360) % 360;
      return `${inPad}dblur=angle=${f(angle)}:radius=${rad},format=yuv420p${outPad}`;
    }

    case 'lens_blur': {
      const a = `lb0_${uid}`, b = `lb1_${uid}`;
      const size = Math.max(2, Math.min(28, Math.round((p.radius ?? 18) * 0.6)));
      const boost = Math.max(1.05, 1.05 + ((p.threshold ?? 65) / 100) * 0.25);
      return [
        `${inPad}avgblur=sizeX=${size}:sizeY=${size},split[${a}][${b}]`,
        `[${b}]eq=contrast=${f(boost)}:gamma=1.12[${a}_hi]`,
        `[${a}][${a}_hi]blend=all_mode=lighten:all_opacity=0.55,format=yuv420p${outPad}`,
      ].join(';');
    }

    // --- 4. Motion & Velocity ---
    case 'camera_shake': {
      const scaleF = safeOverscan(Math.max(8, p.amplitude ?? 14));
      const freq = Math.max(0.5, p.frequency ?? 4);
      const dx = `(${ampEL})*(0.65*sin(6.2832*${f(freq)}*${phL})+0.35*cos(14.137*${f(freq)}*${phL}))`;
      const dy = `(${ampEL})*(0.65*cos(7.5398*${f(freq)}*${phL})+0.35*sin(11.309*${f(freq)}*${phL}))`;
      return `${inPad}scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear,crop=${width}:${height}:x='${esc(`min(max((iw-${width})/2+${dx},0),iw-${width})`)}':y='${esc(`min(max((ih-${height})/2+${dy},0),ih-${height})`)}',format=yuv420p${outPad}`;
    }

    case 'earthquake': {
      const freq = Math.max(0.5, p.frequency ?? 5);
      const maxAmp = Math.max(10, p.amplitude ?? 24);
      const rotRad = ((p.rotation ?? 4) * Math.PI) / 180;
      const scaleF = safeOverscan(maxAmp, 1 + Math.abs(Math.sin(rotRad)) * 1.4);
      const dx = `(${ampEL})*sin(6.2832*${f(freq)}*${phL})`;
      const dy = `(${ampEL})*cos(9.4248*${f(freq)}*${phL})`;
      const rotExpr = `${f(rotRad)}*sin(12.566*${f(freq)}*${phL})`;
      return `${inPad}scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear,rotate='${esc(rotExpr)}':ow=iw:oh=ih,crop=${width}:${height}:x='${esc(`min(max((iw-${width})/2+${dx},0),iw-${width})`)}':y='${esc(`min(max((ih-${height})/2+${dy},0),ih-${height})`)}',format=yuv420p${outPad}`;
    }

    case 'pulse_zoom': {
      const freq = Math.max(0.5, p.frequency ?? 2);
      const zExpr = `1+((${zoomE})-1)*pow(sin(3.1416*${f(freq)}*${ph}),2)`;
      const sx = `W/2+(X-W/2)/(${zExpr})`;
      const sy = `H/2+(Y-H/2)/(${zExpr})`;
      return `${inPad}${sampleRgbGeq(sx, sy, sx, sy, sx, sy)},format=yuv420p${outPad}`;
    }

    case 'swing': {
      const freq = Math.max(0.5, p.frequency ?? 1.5);
      const rotRad = (Math.abs(p.rotation ?? 8) * Math.PI) / 180;
      const scaleF = f(Math.max(1.06, 1 + Math.sin(rotRad) * 1.6));
      const ang = `${f(rotRad)}*sin(6.2832*${f(freq)}*${phL})`;
      return `${inPad}scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear,rotate='${esc(ang)}':ow=iw:oh=ih,crop=${width}:${height},format=yuv420p${outPad}`;
    }

    case 'bounce': {
      const freq = Math.max(0.5, p.frequency ?? 2.5);
      const scaleF = safeOverscan(Math.max(10, p.amplitude ?? 20));
      const dy = `(0-(${ampEL})*abs(sin(3.1416*${f(freq)}*${phL})))`;
      return `${inPad}scale=iw*${scaleF}:ih*${scaleF}:flags=bilinear,crop=${width}:${height}:x='(iw-${width})/2':y='${esc(`min(max((ih-${height})/2+${dy},0),ih-${height})`)}',format=yuv420p${outPad}`;
    }

    case 'wobble': {
      const freq = Math.max(0.5, p.frequency ?? 2.2);
      const wx = `X+(${ampE})*sin(Y/26+6.2832*${f(freq)}*${ph})`;
      const wy = `Y+0.5*(${ampE})*cos(X/32+4.7124*${f(freq)}*${ph})`;
      return `${inPad}${sampleRgbGeq(wx, wy, wx, wy, wx, wy)},format=yuv420p${outPad}`;
    }

    // --- 5. Glitch & Distortion ---
    case 'digital_glitch': {
      const dist = (p.distortion ?? 55) / 100;
      const freq = Math.max(1, p.frequency ?? 3.5);
      const stepT = `floor(${ph}*${f(freq * 4)})`;
      const band = `floor(Y/24)`;
      const h = `abs(sin(${band}*12.9898+${stepT}*78.233))`;
      const activeBand = `gt(${h},${f(1 - 0.35 * dist)})`;
      const tear = `${activeBand}*(sin(${band}*45.1+${stepT}*19.7)*${f(Math.max(8, (p.distortion ?? 55) * 0.7))})`;
      const rx = `X+${tear}+${activeBand}*(${rgbE})`;
      const gx = `X+${tear}`;
      const bx = `X+${tear}-${activeBand}*(${rgbE})`;
      return `${inPad}${sampleRgbGeq(rx, 'Y', gx, 'Y', bx, 'Y')},format=yuv420p${outPad}`;
    }

    case 'vhs_glitch': {
      const dist = (p.distortion ?? 45) / 100;
      const off = Math.max(2, Math.round(p.rgbOffset ?? 10));
      const barY = `mod(${ph}*0.35,1)*H`;
      const inBar = `exp(-pow((Y-${barY})/max(12,H*0.04),2))`;
      const tear = `${inBar}*${f(dist * 36)}*sin(Y/4+${ph}*24)`;
      return `${inPad}${sampleRgbGeq(`X+${tear}+${off}*0.5`, 'Y', `X+${tear}`, 'Y', `X+${tear}-${off}*0.5`, 'Y')},noise=c0s=${Math.max(4, Math.round((p.grainSize ?? 2) * 5))}:c0f=t,format=yuv420p${outPad}`;
    }

    case 'wave_distortion': {
      const amp = `(${f(Math.max(3, (p.distortion ?? 45) * 0.45))})`;
      const freq = Math.max(0.5, p.frequency ?? 2.5);
      const wx = `X+${amp}*sin(Y/22+6.2832*${f(freq)}*${ph})`;
      const wy = `Y+0.6*${amp}*cos(X/28+4.7124*${f(freq)}*${ph})`;
      return `${inPad}${sampleRgbGeq(wx, wy, wx, wy, wx, wy)},format=yuv420p${outPad}`;
    }

    case 'fisheye': {
      const dist = (p.distortion ?? 60) / 100;
      const k1 = f(-0.12 - dist * 0.36);
      const k2 = f(-0.04 - dist * 0.12);
      return `${inPad}lenscorrection=cx=0.5:cy=0.5:k1=${k1}:k2=${k2}:i=bilinear,format=yuv420p${outPad}`;
    }

    case 'pixelate': {
      const px = Math.max(2, Math.min(48, Math.round(p.pixelSize ?? 18)));
      return `${inPad}pixelize=w=${px}:h=${px}:mode=avg,format=yuv420p${outPad}`;
    }

    case 'signal_interference': {
      const dist = (p.distortion ?? 50) / 100;
      const freq = Math.max(1, p.frequency ?? 4);
      const wave = `sin(Y/8+6.2832*${f(freq)}*${ph})*gt(sin(Y/40+${ph}*5),${f(0.45 - 0.35 * dist)})`;
      const tear = `${wave}*${f(dist * 45)}`;
      const snow = `18*sin(X*12.989+Y*78.233+${ph}*43.7)*gt(sin(Y/35+${ph}*7),0.55)`;
      const rExpr = `clip(r(clip(X+${tear}+(${rgbE})*0.5,0,W-1),Y)+${snow},0,255)`;
      const gExpr = `clip(g(clip(X+${tear},0,W-1),Y)+${snow},0,255)`;
      const bExpr = `clip(b(clip(X+${tear}-(${rgbE})*0.5,0,W-1),Y)+${snow},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(rExpr)}':g='${esc(gExpr)}':b='${esc(bExpr)}',format=yuv420p${outPad}`;
    }

    case 'mirror': {
      const mode = p.mirrorMode ?? 'horizontal';
      const mx = mode === 'horizontal' || mode === 'quad' ? `if(lt(X,W/2),X,W-1-X)` : `X`;
      const my = mode === 'vertical' || mode === 'quad' ? `if(lt(Y,H/2),Y,H-1-Y)` : `Y`;
      return `${inPad}${sampleRgbGeq(mx, my, mx, my, mx, my)},format=yuv420p${outPad}`;
    }

    // --- 6. Light & Cinematic ---
    case 'neon_glow': {
      const a = `ng0_${uid}`, b = `ng1_${uid}`, e = `nge_${uid}`;
      const hueDeg = Math.round((Math.atan2(tb - tg, tr - tg * 0.5) * 180) / Math.PI + 360) % 360;
      const sigma = f(Math.max(2, (p.radius ?? 14) * 0.45));
      return [
        `${inPad}split[${a}][${b}]`,
        `[${b}]edgedetect=low=0.08:high=0.28:mode=colormix,gblur=sigma=${sigma},colorize=hue=${hueDeg}:saturation=0.95:lightness=0.55:mix=0.9[${e}]`,
        `[${a}][${e}]blend=all_mode=screen:all_opacity=0.9,format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'bloom': {
      const a = `bl0_${uid}`, b = `bl1_${uid}`, bh = `blh_${uid}`;
      const sigma = f(Math.max(2, (p.radius ?? 20) * 0.6));
      const thNorm = `clip((${threshE})/100,0.2,0.92)`;
      const luma = `(0.2126*r(X,Y)+0.7152*g(X,Y)+0.0722*b(X,Y))/255`;
      const ex = (g) => `clip(${g}(X,Y)*clip((${luma}-(${thNorm}))/max(0.08,1-(${thNorm})),0,1)*1.3,0,255)`;
      return [
        `${inPad}split[${a}][${b}]`,
        `[${b}]format=rgb24,geq=r='${esc(ex('r'))}':g='${esc(ex('g'))}':b='${esc(ex('b'))}',gblur=sigma=${sigma},format=yuv420p[${bh}]`,
        `[${a}][${bh}]blend=all_mode=screen:all_opacity=0.85,format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'lens_flare': {
      const cx = `W*(0.5+0.35*sin(1.2*${ph}))`;
      const cy = `H*(0.5-0.3*cos(0.9*${ph}))`;
      const rad = `sqrt(pow((X-${cx})/W,2)+pow((Y-${cy})/H,2))`;
      const orb = `exp(-pow(${rad}/0.16,2))`;
      const streak = `exp(-pow((Y-${cy})/max(4,H*0.025),2))*exp(-pow((X-${cx})/(W*0.45),2))`;
      const glow = `(0.55*${orb}+0.65*${streak})`;
      const ch = (g, c) => `clip(${g}(X,Y)+${f(c * 235)}*${glow},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r', tr))}':g='${esc(ch('g', tg))}':b='${esc(ch('b', tb))}',format=yuv420p${outPad}`;
    }

    case 'light_leak': {
      const sweep = `(0.5+0.4*sin(${ph}))`;
      const d = `sqrt(pow(X/W-${sweep},2)+pow(Y/H-0.15,2))`;
      const fall = Math.max(0.2, (p.falloff ?? 35) / 100);
      const wash = `0.65*exp(-pow(${d}/${f(0.45 + 0.45 * fall)},2))`;
      const ch = (g, c) => `clip(${g}(X,Y)+${f(c * 220)}*${wash},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r', tr))}':g='${esc(ch('g', tg))}':b='${esc(ch('b', tb))}',format=yuv420p${outPad}`;
    }

    case 'film_burn': {
      const edge = `sqrt(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2))`;
      const wave = `(0.5+0.5*sin(3.1416*${ph}+${edge}*2.5))`;
      const burn = `0.8*pow(clip(${edge}-0.25+0.3*${wave},0,1),2)`;
      const ch = (g, c) => `clip(${g}(X,Y)+${f(c * 245)}*${burn},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r', tr))}':g='${esc(ch('g', tg))}':b='${esc(ch('b', tb))}',format=yuv420p${outPad}`;
    }

    case 'film_grain': {
      const str = Math.max(4, Math.min(45, Math.round((p.grainSize ?? 2) * 8)));
      return `${inPad}noise=c0s=${str}:c0f=t+u:all_seed=42,format=yuv420p${outPad}`;
    }

    case 'cinematic_flicker': {
      const freq = Math.max(0.5, p.frequency ?? 2.2);
      const bExpr = `0.065*sin(6.2832*${f(freq)}*${phL})+0.025*cos(15.708*${f(freq)}*${phL})`;
      return `${inPad}eq=brightness='${esc(bExpr)}':eval=frame,format=yuv420p${outPad}`;
    }

    // --- 7. Trail & Retro ---
    case 'echo_trail': {
      const n = Math.max(2, Math.min(6, Math.round(p.trailLength ?? 5)));
      const dec = Math.max(0.1, Math.min(0.95, p.decay ?? 0.7));
      const weights = Array.from({ length: n }, (_, i) => f(Math.pow(dec, n - 1 - i))).join(' ');
      return `${inPad}tmix=frames=${n}:weights='${weights}',format=yuv420p${outPad}`;
    }

    case 'ghosting': {
      const n = Math.max(2, Math.min(6, Math.round(p.trailLength ?? 4)));
      const dec = Math.max(0.1, Math.min(0.95, p.decay ?? 0.62));
      const weights = Array.from({ length: n }, (_, i) => f(Math.pow(dec, n - 1 - i))).join(' ');
      const a = `gh0_${uid}`, b = `gh1_${uid}`, gm = `ghm_${uid}`;
      const off = Math.max(2, Math.round((p.amplitude ?? 14) * 0.6));
      return [
        `${inPad}split[${a}][${b}]`,
        `[${b}]tmix=frames=${n}:weights='${weights}',rgbashift=rh=${off}:bh=${-off}:edge=smear[${gm}]`,
        `[${a}][${gm}]blend=all_mode=screen:all_opacity=0.62,format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'double_exposure': {
      const z = f(Math.max(1.03, Math.min(1.5, p.zoom ?? 1.12)));
      const dec = Math.max(0.1, Math.min(0.95, p.decay ?? 0.72));
      const delay = f(Math.min(0.35, Math.max(0.08, (p.trailLength ?? 5) * 0.04)));
      const a = `de0_${uid}`, b = `de1_${uid}`, dz = `dez_${uid}`;
      return [
        `${inPad}split[${a}][${b}]`,
        `[${b}]tpad=start_duration=${delay}:start_mode=clone,trim=duration=${f(dur)},setpts=PTS-STARTPTS,scale=iw*${z}:ih*${z}:flags=bilinear,crop=${width}:${height}[${dz}]`,
        `[${a}][${dz}]blend=all_mode=screen:all_opacity=${f(dec * 0.85)}:eof_action=pass,format=yuv420p${outPad}`,
      ].join(';');
    }

    case 'retro_crt': {
      const px = Math.max(2, Math.round(p.pixelSize ?? 6));
      const fall = Math.max(0.1, (p.falloff ?? 45) / 100);
      const scan = `(0.76+0.24*cos(6.2832*Y/${px}))`;
      const vig = `(1-${f(0.45 * fall)}*(pow((X-W/2)/(W/2),2)+pow((Y-H/2)/(H/2),2)))`;
      const triadR = `(0.9+0.15*sin(6.2832*X/${px}))`;
      const triadG = `(0.9+0.15*sin(6.2832*(X+${f(px / 3)})/${px}))`;
      const triadB = `(0.9+0.15*sin(6.2832*(X+${f((2 * px) / 3)})/${px}))`;
      const ch = (g, triad) => `clip(${g}(X,Y)*${scan}*${vig}*${triad},0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r', triadR))}':g='${esc(ch('g', triadG))}':b='${esc(ch('b', triadB))}',format=yuv420p${outPad}`;
    }

    case 'scanlines': {
      const px = Math.max(2, Math.round(p.pixelSize ?? 6));
      const ch = (g) => `clip(${g}(X,Y)*if(lt(mod(Y,${px}),${Math.max(1, Math.floor(px / 2))}),0.42,1),0,255)`;
      return `${inPad}format=rgb24,geq=r='${esc(ch('r'))}':g='${esc(ch('g'))}':b='${esc(ch('b'))}',format=yuv420p${outPad}`;
    }

    case 'old_film': {
      const vig = f(Math.max(0.2, ((p.falloff ?? 55) / 100) * 0.55));
      const str = Math.max(5, Math.round((p.grainSize ?? 3) * 8));
      return `${inPad}colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131,noise=c0s=${str}:c0f=t+u:all_seed=19,vignette=angle=PI/${f(1.5 + (1 - Number(vig)) * 2)},format=yuv420p${outPad}`;
    }

    default:
      throw new Error(`Unsupported effect preset for rendering: ${preset?.id || item.type}`);
  }
}

function blendModeExpr(mode, str) {
  if (mode === 'screen') {
    const s = `(255-(255-A)*(255-B)/255)`;
    return `clip(A*(1-(${str}))+(${s})*(${str}),0,255)`;
  }
  if (mode === 'add') {
    const s = `min(255,A+B)`;
    return `clip(A*(1-(${str}))+(${s})*(${str}),0,255)`;
  }
  if (mode === 'overlay') {
    const s = `if(lt(A,128),2*A*B/255,255-2*(255-A)*(255-B)/255)`;
    return `clip(A*(1-(${str}))+(${s})*(${str}),0,255)`;
  }
  if (mode === 'multiply') {
    const s = `(A*B/255)`;
    return `clip(A*(1-(${str}))+(${s})*(${str}),0,255)`;
  }
  return `clip(A*(1-(${str}))+B*(${str}),0,255)`;
}

/**
 * Append effect-track filter steps after `[v]` video assembly and before captions/watermarks/branding.
 * @param {string} srcPad
 * @param {number} edlDuration
 * @param {Array<{trackIndex:number, trackId:string, item:object}>} sortedEffects
 * @param {number} width
 * @param {number} height
 * @param {number} fps
 * @returns {{ steps: string[], outputPad: string }}
 */
export function buildEffectTracksFilter(srcPad, edlDuration, sortedEffects, width, height, fps) {
  const active = (sortedEffects ?? []).filter(({ item }) => {
    if (!item || item.enabled === false) return false;
    const defaults = defaultEffectParams(item.type);
    if (isStaticallyZero(item, defaults)) return false;
    const start = Math.max(0, item.start);
    const end = Math.min(edlDuration, item.start + item.duration);
    return end - start >= 0.5 / Math.max(1, fps);
  });

  if (active.length === 0) {
    return { steps: [], outputPad: srcPad };
  }

  const steps = [];
  let curPad = srcPad;
  for (let i = 0; i < active.length; i++) {
    const { item } = active[i];
    const defaults = defaultEffectParams(item.type);
    const start = Math.max(0, item.start);
    const end = Math.min(edlDuration, item.start + item.duration);
    const dur = Math.max(0.01, end - start);
    const bPad = `[vfx_b_${i}]`;
    const tPad = `[vfx_t_${i}]`;
    const trPad = `[vfx_tr_${i}]`;
    const fxPad = `[vfx_fx_${i}]`;
    const nextPad = i === active.length - 1 ? '[v_fx]' : `[vfx_s_${i}]`;

    steps.push(`${curPad}split${bPad}${tPad}`);
    steps.push(`${tPad}trim=start=${f(start)}:end=${f(end)},setpts=PTS-STARTPTS${trPad}`);
    const branch = compileEffectBranch(trPad, fxPad, item, dur, width, height, i);
    steps.push(branch);

    const fxShifted = `[vfx_sh_${i}]`;
    steps.push(`${fxPad}setpts=PTS+(${f(start)})/TB${fxShifted}`);

    // Blend in timeline space where local time = T - start
    const localT = `(T-${f(start)})`;
    const str = strengthExpr(item, defaults, dur, localT);
    const mode = item.params?.blendMode ?? 'normal';
    const bExpr = blendModeExpr(mode, str);
    steps.push(`${bPad}${fxShifted}blend=all_expr='${esc(bExpr)}':enable='between(t,${f(start)},${f(end)})':eof_action=pass,format=yuv420p${nextPad}`);
    curPad = nextPad;
  }

  return { steps, outputPad: curPad };
}
