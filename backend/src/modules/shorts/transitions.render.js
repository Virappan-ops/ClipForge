/**
 * FFmpeg filtergraph builder for Phase 1D-B video transitions.
 * Converts validated transition presets cleanly into bounded native FFmpeg filters
 * and deterministic `xfade=transition=custom` expressions (no user-supplied strings).
 *
 * Clean-room FFmpeg adaptation of transition algorithms from FilmCraft
 * (https://github.com/storytold/filmcraft, MIT OR Apache-2.0,
 * Copyright (c) 2026 ArtCraft Team and the FilmCraft contributors,
 * upstream commit 5997f09e0f45bd8b94a382194bcfebe0537d5206).
 */
import {
  directionVector,
  normalizeTransition,
  parseHexRgb01,
} from '../../../../shared/edl/transitions.mjs';

const f = (n) => Number(Number(n).toFixed(4));

function easingExpr(easing = 'easeInOut') {
  if (easing === 'linear') return 'P';
  if (easing === 'easeIn') return 'pow(P,3)';
  if (easing === 'easeOut') return '(1-pow(1-P,3))';
  return 'if(lt(P,0.5),4*pow(P,3),1-pow(-2*P+2,3)/2)';
}

function planeRgb255(rgb01) {
  const [r, g, b] = rgb01.map((c) => f(c * 255));
  return `(eq(PLANE,2)*${r}+eq(PLANE,0)*${g}+eq(PLANE,1)*${b})`;
}

function escapeExpr(expr) {
  return expr.replace(/,/g, '\\,');
}

function sampleClamped(which, uxExpr, uyExpr) {
  const input = which[0];
  const coords = `clip(${uxExpr},0,W-1),clip(${uyExpr},0,H-1)`;
  return `if(eq(PLANE,0),${input}0(${coords}),if(eq(PLANE,1),${input}1(${coords}),${input}2(${coords})))`;
}

function buildCustomTransitionExpr(tx) {
  const e = `ld(9)`;
  const bell = `ld(8)`;
  const midMix = `ld(7)`;
  const preamble = `st(9,${easingExpr(tx.easing)});st(8,pow(4*P*(1-P),2)*(3-8*P*(1-P)));st(7,clip((${e}-0.3)/0.4,0,1)*clip((${e}-0.3)/0.4,0,1)*(3-2*clip((${e}-0.3)/0.4,0,1)))`;
  const [dx, dy] = directionVector(tx.direction);
  const inten = (tx.intensity ?? 75) / 100;
  const zoom = tx.zoom ?? 1.85;
  const blur = (tx.blur ?? 45) / 100;
  const rgbShift = tx.rgbSplit ?? 16;
  const shakeAmp = tx.shake ?? 22;
  const shakeFreq = tx.frequency ?? 18;
  const feather = Math.max(0.005, (tx.feather ?? 15) / 100);
  const flashCol = planeRgb255(parseHexRgb01(tx.flashColor ?? '#ffffff'));

  const rgbChannelShift = `((eq(PLANE,2)-eq(PLANE,1))*`;
  const flashPeak = (sigma = 0.14, gain = 0.9) => `(${f(inten * gain)}*exp(-pow((P-0.5)/${sigma},2)))`;

  switch (tx.type) {
    case 'smooth_zoom': {
      const zSpan = f(zoom - 1);
      const za = tx.mode === 'out'
        ? `(1+${zSpan}*(1-pow(clip(P*2,0,1),2)))`
        : `(1+${zSpan}*pow(clip(P*2,0,1),2))`;
      const zb = tx.mode === 'out'
        ? `(1/${f(zoom)}+(1-1/${f(zoom)})*clip((P-0.5)*2,0,1))`
        : `(1+${zSpan}*pow(1-clip((P-0.5)*2,0,1),2))`;
      return `${preamble};st(0,(X-W/2)/${za}+W/2);st(1,(Y-H/2)/${za}+H/2);st(2,(X-W/2)/${zb}+W/2);st(3,(Y-H/2)/${zb}+H/2);${sampleClamped('a0', 'ld(0)', 'ld(1)')}*(1-${midMix})+${sampleClamped('b0', 'ld(2)', 'ld(3)')}*${midMix}`;
    }

    case 'punch_zoom': {
      const zSpan = f(zoom - 1);
      const za = `(1+${zSpan}*pow(${e},2.4))`;
      const zb = `(1+${f(zSpan * 0.65)}*(1-pow(${e},0.75)))`;
      const contrastBoost = f(0.28 * inten);
      return `${preamble};st(0,(X-W/2)/${za}+W/2);st(1,(Y-H/2)/${za}+H/2);st(2,(X-W/2)/${zb}+W/2);st(3,(Y-H/2)/${zb}+H/2);st(4,${sampleClamped('a0', 'ld(0)', 'ld(1)')}*(1-${midMix})+${sampleClamped('b0', 'ld(2)', 'ld(3)')}*${midMix});clip(128+(ld(4)-128)*(1+${contrastBoost}*${bell}),0,255)`;
    }

    case 'radial_blur_zoom': {
      const zSpan = f(zoom - 1);
      const za = `(1+${zSpan}*pow(${e},1.8))`;
      const zb = `(1+${zSpan}*pow(1-${e},1.8))`;
      const blurK = f(0.22 * Math.max(0.2, blur));
      const taps = (which, zx, zy) =>
        `((${sampleClamped(which, zx, zy)}+${sampleClamped(which, `${zx}-(X-W/2)*${blurK}*${bell}*0.5`, `${zy}-(Y-H/2)*${blurK}*${bell}*0.5`)}+${sampleClamped(which, `${zx}-(X-W/2)*${blurK}*${bell}`, `${zy}-(Y-H/2)*${blurK}*${bell}`)})/3)`;
      return `${preamble};st(0,(X-W/2)/${za}+W/2);st(1,(Y-H/2)/${za}+H/2);st(2,(X-W/2)/${zb}+W/2);st(3,(Y-H/2)/${zb}+H/2);${taps('a0', 'ld(0)', 'ld(1)')}*(1-${midMix})+${taps('b0', 'ld(2)', 'ld(3)')}*${midMix}`;
    }

    case 'spin_zoom': {
      const sign = tx.direction === 'ccw' ? -1 : 1;
      const maxAng = f(sign * 1.4);
      const zSpan = f(zoom - 1);
      const angA = `(${maxAng}*pow(P,1.7))`;
      const angB = `(${-maxAng}*pow(1-P,1.7))`;
      const z = `(1+${zSpan}*${bell})`;
      return `${preamble};st(0,(X-W/2)/${z});st(1,(Y-H/2)/${z});st(2,ld(0)*cos(${angA})-ld(1)*sin(${angA})+W/2);st(3,ld(0)*sin(${angA})+ld(1)*cos(${angA})+H/2);st(4,ld(0)*cos(${angB})-ld(1)*sin(${angB})+W/2);st(5,ld(0)*sin(${angB})+ld(1)*cos(${angB})+H/2);${sampleClamped('a0', 'ld(2)', 'ld(3)')}*(1-${midMix})+${sampleClamped('b0', 'ld(4)', 'ld(5)')}*${midMix}`;
    }

    case 'warp_zoom': {
      const sign = tx.mode === 'out' ? -1 : 1;
      const z = `(1+${f(zoom - 1)}*${bell})`;
      const warp = f(sign * 0.45 * inten);
      const chroma = f(8 * inten);
      return `${preamble};st(0,(X-W/2)/W);st(1,(Y-H/2)/H);st(2,ld(0)*ld(0)+ld(1)*ld(1));st(3,(1+${warp}*${bell}*ld(2))/${z});st(4,ld(0)*ld(3)*W+W/2);st(5,ld(1)*ld(3)*H+H/2);${sampleClamped('a0', `ld(4)+${rgbChannelShift}${chroma}*${bell})`, 'ld(5)')}*(1-${midMix})+${sampleClamped('b0', `ld(4)-${rgbChannelShift}${chroma}*${bell})`, 'ld(5)')}*${midMix}`;
    }

    case 'white_flash': {
      const fl = flashPeak(0.14, 0.92);
      const cut = `clip((P-0.44)/0.12,0,1)`;
      return `${preamble};st(0,A*(1-${cut})+B*${cut});clip(ld(0)*(1-${fl})+${flashCol}*${fl},0,255)`;
    }

    case 'black_flash': {
      const fl = flashPeak(0.13, 0.96);
      const cut = `clip((P-0.44)/0.12,0,1)`;
      return `${preamble};st(0,A*(1-${cut})+B*${cut});clip(ld(0)*(1-${fl}),0,255)`;
    }

    case 'flash_zoom': {
      const fl = flashPeak(0.15, 0.88);
      const zSpan = f(zoom - 1);
      const za = `(1+${zSpan}*pow(clip(P*2,0,1),2))`;
      const zb = `(1+${zSpan}*pow(1-clip((P-0.5)*2,0,1),2))`;
      return `${preamble};st(0,(X-W/2)/${za}+W/2);st(1,(Y-H/2)/${za}+H/2);st(2,(X-W/2)/${zb}+W/2);st(3,(Y-H/2)/${zb}+H/2);st(4,${sampleClamped('a0', 'ld(0)', 'ld(1)')}*(1-${midMix})+${sampleClamped('b0', 'ld(2)', 'ld(3)')}*${midMix});clip(ld(4)*(1-${fl})+${flashCol}*${fl},0,255)`;
    }

    case 'rgb_flash': {
      const fl = flashPeak(0.15, 0.78);
      const sh = f(rgbShift);
      const off = `${rgbChannelShift}${sh}*${bell})`;
      return `${preamble};st(0,${sampleClamped('a0', `X+${off}`, 'Y')}*(1-${midMix})+${sampleClamped('b0', `X+${off}`, 'Y')}*${midMix});clip(ld(0)+${fl}*220*(0.7+0.3*eq(PLANE,2)),0,255)`;
    }

    case 'lens_flare_sweep': {
      const fx = `(W*0.5+${f(dx)}*W*0.95*(${e}-0.5))`;
      const fy = `(H*0.5+${f(dy)}*H*0.95*(${e}-0.5))`;
      const core = `(exp(-(pow(X-${fx},2)+pow(Y-${fy},2))/pow(H*0.09,2))*1.6+exp(-(pow(X-${fx},2)+pow(Y-${fy},2))/pow(H*0.32,2))*0.55)`;
      const streak = `(exp(-abs(Y-${fy})/(H*0.018))*exp(-abs(X-${fx})/(W*0.42))*1.25)`;
      const gain = `((${core}+${streak})*${f(inten * 0.85)}*${bell})`;
      return `${preamble};st(0,A*(1-${midMix})+B*${midMix});clip(ld(0)+${flashCol}*${gain},0,255)`;
    }

    case 'light_leak': {
      const c1x = `(W*(0.15+0.7*${e}))`;
      const c1y = `(H*(0.3+0.35*sin(P*3.14159)))`;
      const c2x = `(W*(0.85-0.65*${e}))`;
      const c2y = `(H*(0.68-0.25*sin(P*3.14159)))`;
      const blob1 = `exp(-(pow(X-${c1x},2)+pow(Y-${c1y},2))/pow(max(W,H)*0.36,2))`;
      const blob2 = `exp(-(pow(X-${c2x},2)+pow(Y-${c2y},2))/pow(max(W,H)*0.28,2))`;
      const glow = `((${blob1}*0.85+${blob2}*0.65)*${f(inten)}*${bell})`;
      return `${preamble};st(0,A*(1-${midMix})+B*${midMix});clip(ld(0)+${flashCol}*${glow},0,255)`;
    }

    case 'film_burn': {
      const scale = `0.014`;
      const noise = `(0.5+0.28*sin(X*${scale}+Y*0.009)*cos(Y*0.013-X*0.007)+0.22*sin(X*0.031-Y*0.024))`;
      const lumA = `((0.2126*a2(X,Y)+0.7152*a0(X,Y)+0.0722*a1(X,Y))/255*0.65)`;
      const field = `(0.58*${noise}+0.42*(1-${lumA}))`;
      const sw = f(Math.max(0.06, feather * 0.25));
      const thr = `(-${sw}+${e}*(1+2*${sw}))`;
      const d = `(${field}-(${thr}))`;
      const k = `(1-clip((ld(0)+${sw}*0.35)/(${sw}*0.7),0,1))`;
      const edge = `(exp(-pow(ld(0)/(${sw}*0.55),2))*${bell}*${f(inten * 1.45)})`;
      const charred = `(1-0.45*exp(-pow(max(ld(0),0)/${sw},2))*${bell})`;
      return `${preamble};st(0,${d});st(1,A*(1-${k})+B*${k});clip(ld(1)*${charred}+${flashCol}*${edge},0,255)`;
    }

    case 'smooth_slide':
    case 'warp_slide':
    case 'whip_pan':
    case 'elastic_push': {
      let prog = e;
      if (tx.type === 'whip_pan') {
        prog = `((1/(1+exp(-(P-0.5)*14))-1/(1+exp(7)))/(1/(1+exp(-7))-1/(1+exp(7))))`;
      } else if (tx.type === 'elastic_push') {
        const wOsc = f((2 + 4 * inten) * Math.PI);
        const kDecay = f(4 + 6 * (1 - inten));
        prog = `((1-exp(-${kDecay}*pow(P,1.5))*cos(${wOsc}*pow(P,1.5)))+pow(P,1.5)*exp(-${kDecay})*cos(${wOsc}))`;
      }
      const shear = tx.type === 'warp_slide'
        ? `(${f(inten * 0.14)}*${bell}*sin((${dx ? 'Y/H' : 'X/W'})*3.14159))`
        : '0';
      const travelX = f(dx);
      const travelY = f(dy);
      const offsetX = `((${prog}+${shear})*W*${travelX})`;
      const offsetY = `((${prog}+${shear})*H*${travelY})`;
      const ax = `X-(${offsetX})`;
      const ay = `Y-(${offsetY})`;
      const bx = `X-(${offsetX})+W*${travelX}`;
      const by = `Y-(${offsetY})+H*${travelY}`;
      const inCond = dx !== 0 ? 'gte(ld(2),0)*lt(ld(2),W)' : 'gte(ld(3),0)*lt(ld(3),H)';
      return `${preamble};st(0,${offsetX});st(1,${offsetY});st(2,${ax.replaceAll(offsetX, 'ld(0)')});st(3,${ay.replaceAll(offsetY, 'ld(1)')});st(4,${bx.replaceAll(offsetX, 'ld(0)')});st(5,${by.replaceAll(offsetY, 'ld(1)')});if(${inCond},${sampleClamped('a0', 'ld(2)', 'ld(3)')},${sampleClamped('b0', 'ld(4)', 'ld(5)')})`;
    }

    case 'smooth_spin': {
      const sign = tx.direction === 'ccw' ? -1 : 1;
      const halfTurn = f(sign * Math.PI);
      const angA = `(${halfTurn}*0.5*pow(clip(P*2,0,1),2))`;
      const angB = `(${-halfTurn}*0.5*pow(1-clip((P-0.5)*2,0,1),2))`;
      const s = `(1+${f(0.25 * inten)}*${bell})`;
      return `${preamble};st(0,(X-W/2)/${s});st(1,(Y-H/2)/${s});if(lt(P,0.5),${sampleClamped('a0', `ld(0)*cos(${angA})-ld(1)*sin(${angA})+W/2`, `ld(0)*sin(${angA})+ld(1)*cos(${angA})+H/2`)},${sampleClamped('b0', `ld(0)*cos(${angB})-ld(1)*sin(${angB})+W/2`, `ld(0)*sin(${angB})+ld(1)*cos(${angB})+H/2`)})`;
    }

    case 'rgb_split': {
      const sh = f(rgbShift * inten);
      const offX = dx !== 0 ? `${rgbChannelShift}${f(dx)}*${sh}*${bell})` : (dy === 0 ? `${rgbChannelShift}${sh}*${bell})` : '0');
      const offY = dy !== 0 ? `${rgbChannelShift}${f(dy)}*${sh}*${bell})` : '0';
      return `${preamble};${sampleClamped('a0', `X+${offX}`, `Y+${offY}`)}*(1-${midMix})+${sampleClamped('b0', `X+${offX}`, `Y+${offY}`)}*${midMix}`;
    }

    case 'digital_glitch': {
      const maxOff = f(0.22 * inten);
      const rgb = f(rgbShift * inten);
      const stepT = `floor(P*24)`;
      const band = `floor(Y/(H/14))`;
      const sHash = `sin(${band}*12.9898+${stepT}*78.233)*43758.5453`;
      const rnd = `((${sHash}-floor(${sHash}))-0.5)`;
      const gate = `gt(abs(sin(${band}*19.3+${stepT}*41.7)),0.45)`;
      const ox = `(${gate}*${rnd}*W*${maxOff}*${bell})`;
      const bHash = `sin(${band}*91.7)*137.3`;
      const swap = `clip(lt(${bHash}-floor(${bHash}),0.3+0.4*P)*${bell}+${midMix}*(1-${bell}),0,1)`;
      const splitX = `(${ox}+${rgbChannelShift}${rgb}*${bell}))`;
      return `${preamble};st(0,${splitX});st(1,${swap});${sampleClamped('a0', 'X-ld(0)', 'Y')}*(1-ld(1))+${sampleClamped('b0', 'X-ld(0)', 'Y')}*ld(1)`;
    }

    case 'camera_shake':
    case 'shake_flash': {
      const amp = f(shakeAmp);
      const wHz = f(shakeFreq * 2 * Math.PI);
      const ox = `(${amp}*${bell}*(0.7*sin(P*${wHz})+0.3*cos(P*${f(shakeFreq * 11.7)})))`;
      const oy = `(${amp}*${bell}*(0.7*cos(P*${f(shakeFreq * 7.3)})+0.3*sin(P*${f(shakeFreq * 14.1)})))`;
      const z = `(1+0.12*${bell})`;
      const baseMix = `(${sampleClamped('a0', `(X-W/2)/${z}+W/2+${ox}`, `(Y-H/2)/${z}+H/2+${oy}`)}*(1-${midMix})+${sampleClamped('b0', `(X-W/2)/${z}+W/2+${ox}`, `(Y-H/2)/${z}+H/2+${oy}`)}*${midMix})`;
      if (tx.type === 'shake_flash') {
        const fl = flashPeak(0.14, 0.88);
        return `${preamble};st(0,${baseMix});clip(ld(0)*(1-${fl})+${flashCol}*${fl},0,255)`;
      }
      return `${preamble};${baseMix}`;
    }

    case 'glitch_zoom': {
      const zSpan = f(zoom - 1);
      const z = `(1+${zSpan}*pow(sin(P*3.14159),1.4))`;
      const stepT = `floor(P*24)`;
      const band = `floor(Y/(H/12))`;
      const gHash = `sin(${band}*7.7+${stepT}*51.3)*9173.1`;
      const jitter = `(gt(abs(sin(${band}*15.1+${stepT}*33.9)),0.5)*((${gHash}-floor(${gHash}))-0.5)*W*${f(0.14 * inten)}*${bell})`;
      const rgb = f(rgbShift * inten);
      const splitX = `(${jitter}+${rgbChannelShift}${rgb}*${bell}))`;
      return `${preamble};st(0,(X-W/2)/${z}+W/2-${splitX});st(1,(Y-H/2)/${z}+H/2);${sampleClamped('a0', 'ld(0)', 'ld(1)')}*(1-${midMix})+${sampleClamped('b0', 'ld(0)', 'ld(1)')}*${midMix}`;
    }

    case 'directional_wipe':
    case 'soft_edge_reveal': {
      const sw = tx.type === 'soft_edge_reveal' ? f(Math.max(0.18, feather * 0.45)) : f(Math.max(0.01, feather * 0.25));
      let axis = 'X/W';
      if (tx.direction === 'right') axis = '(1-X/W)';
      else if (tx.direction === 'up') axis = 'Y/H';
      else if (tx.direction === 'down') axis = '(1-Y/H)';
      const thr = `(-${sw}+${e}*(1+2*${sw}))`;
      const m = `clip((${thr}-${axis}+${sw}*0.5)/${sw},0,1)`;
      return `${preamble};st(0,${m});st(1,ld(0)*ld(0)*(3-2*ld(0)));A*(1-ld(1))+B*ld(1)`;
    }

    case 'diagonal_mask': {
      const sw = f(Math.max(0.015, feather * 0.28));
      let field = '((X/W+Y/H)*0.5)';
      if (tx.direction === 'tr') field = '(((1-X/W)+Y/H)*0.5)';
      else if (tx.direction === 'bl') field = '((X/W+(1-Y/H))*0.5)';
      else if (tx.direction === 'br') field = '(((1-X/W)+(1-Y/H))*0.5)';
      const thr = `(-${sw}+${e}*(1+2*${sw}))`;
      const m = `clip((${thr}-${field}+${sw}*0.5)/${sw},0,1)`;
      return `${preamble};st(0,${m});st(1,ld(0)*ld(0)*(3-2*ld(0)));A*(1-ld(1))+B*ld(1)`;
    }

    case 'circle_reveal': {
      const sw = f(Math.max(0.015, feather * 0.22));
      const rNorm = `(hypot(X-W/2,Y-H/2)/hypot(W/2,H/2))`;
      const thr = `(-${sw}+${e}*(1+2*${sw}))`;
      const m = tx.mode === 'close'
        ? `clip((${rNorm}-(1-${thr})+${sw}*0.5)/${sw},0,1)`
        : `clip(((${thr})-${rNorm}+${sw}*0.5)/${sw},0,1)`;
      return `${preamble};st(0,${m});st(1,ld(0)*ld(0)*(3-2*ld(0)));A*(1-ld(1))+B*ld(1)`;
    }

    case 'split_reveal': {
      const sw = f(Math.max(0.01, feather * 0.18));
      const d = tx.mode === 'vertical' ? `(abs(Y/H-0.5)*2)` : `(abs(X/W-0.5)*2)`;
      const thr = `(-${sw}+${e}*(1+2*${sw}))`;
      const m = `clip((${thr}-${d}+${sw}*0.5)/${sw},0,1)`;
      return `${preamble};st(0,${m});st(1,ld(0)*ld(0)*(3-2*ld(0)));A*(1-ld(1))+B*ld(1)`;
    }

    case 'dip_to_black':
      return `${preamble};if(lt(${e},0.5),A*(1-2*${e}),B*(2*${e}-1))`;

    case 'dip_to_white':
      return `${preamble};if(lt(${e},0.5),A*(1-2*${e})+255*(2*${e}),B*(2*${e}-1)+255*(2-2*${e}))`;

    case 'film_dissolve': {
      const gamma = f(1 + 1.2 * inten);
      const invG = f(1 / (1 + 1.2 * inten));
      return `${preamble};st(0,pow(clip(A/255,0,1),${invG})*(1-${e})+pow(clip(B/255,0,1),${invG})*${e});pow(clip(ld(0),0,1),${gamma})*255`;
    }

    case 'smooth_blur':
    case 'fade':
    case 'cross_dissolve':
    default:
      return `${preamble};A*(1-${e})+B*${e}`;
  }
}

/**
 * Builds the FFmpeg filtergraph segment merging two aligned `txFrames`-length overlap
 * streams (`padA`, `padB`) at duration `txDuration` into `[outPad]`.
 */
export function buildBoundaryTransitionFilter({
  padA,
  padB,
  outPad,
  transition,
  txDuration,
  tag,
  graph,
}) {
  const tx = normalizeTransition(transition);
  if (tx.type === 'none' || txDuration <= 0) {
    graph.push(`${padA}null${outPad}`);
    return;
  }

  // Optional directional / Gaussian pre-blur for motion-blur & optical blur transitions
  let inA = padA;
  let inB = padB;
  const blurPct = tx.blur ?? 0;
  const needsSoftBlur =
    (tx.type === 'smooth_blur' && blurPct > 2) ||
    (tx.type === 'whip_pan' && blurPct > 5) ||
    (tx.type === 'warp_slide' && blurPct > 5) ||
    (tx.type === 'smooth_slide' && blurPct > 5) ||
    (tx.type === 'smooth_spin' && blurPct > 5) ||
    (tx.type === 'spin_zoom' && blurPct > 5) ||
    (tx.type === 'smooth_zoom' && blurPct > 5);

  if (needsSoftBlur) {
    const sigmaMax = tx.type === 'smooth_blur' ? (blurPct / 100) * 16 : (blurPct / 100) * 8;
    const isHoriz = tx.direction === 'left' || tx.direction === 'right';
    const isVert = tx.direction === 'up' || tx.direction === 'down';
    const sigX = isVert ? Math.max(0.5, sigmaMax * 0.25) : sigmaMax;
    const sigY = isHoriz ? Math.max(0.5, sigmaMax * 0.25) : sigmaMax;
    const ga = `[txba_${tag}]`;
    const gb = `[txbb_${tag}]`;
    const blurA = `gblur=sigma=${f(sigX)}:sigmaV=${f(sigY)}`;
    // Fade the blur in and out so a detailed source stays sharp at both cut edges.
    const weight = `pow(sin(PI*clip(T/${f(txDuration)},0,1)),2)`;
    for (const [pad, output, suffix] of [[padA, ga, 'a'], [padB, gb, 'b']]) {
      const clean = `[clean_${tag}_${suffix}]`;
      const copy = `[copy_${tag}_${suffix}]`;
      const blurred = `[blur_${tag}_${suffix}]`;
      graph.push(`${pad}format=gbrp,split=2${clean}${copy}`,
        `${copy}${blurA}${blurred}`,
        `${clean}${blurred}blend=all_expr='${escapeExpr('A+(B-A)*' + weight)}'${output}`);
    }
    inA = ga;
    inB = gb;
  }

  if (inA === padA) {
    const ga = `[txra_${tag}]`;
    graph.push(`${padA}format=gbrp${ga}`);
    inA = ga;
  }
  if (inB === padB) {
    const gb = `[txrb_${tag}]`;
    graph.push(`${padB}format=gbrp${gb}`);
    inB = gb;
  }

  // Pure native C crossfade shortcut when linear cross_dissolve
  if (tx.type === 'cross_dissolve' && tx.easing === 'linear') {
    graph.push(`${inA}${inB}xfade=transition=fade:duration=${f(txDuration)}:offset=0,format=yuv420p${outPad}`);
    return;
  }

  // xfade supplies P=1 at the outgoing edge; catalogue progress starts at zero.
  const expr = buildCustomTransitionExpr(tx).replace(/\bP\b/g, '(1-P)');
  graph.push(
    `${inA}${inB}xfade=transition=custom:duration=${f(txDuration)}:offset=0:expr='${escapeExpr(expr)}',format=yuv420p${outPad}`,
  );
}

/**
 * Applies standalone entrance Fade In or exit Fade Out on a single video clip stream
 * without overlapping adjacent clips.
 */
export function buildStandaloneFadeFilter(srcPad, dstPad, clip, fps, fadeInTx, fadeOutTx, graph) {
  const filters = [];
  if (fadeInTx && fadeInTx.type === 'fade' && fadeInTx.duration > 0) {
    const d = f(fadeInTx.duration);
    const col = (fadeInTx.flashColor || '#000000').replace('#', '0x');
    filters.push(`fade=t=in:st=0:d=${d}:color=${col}`);
  }
  if (fadeOutTx && fadeOutTx.type === 'fade' && fadeOutTx.duration > 0) {
    const d = f(fadeOutTx.duration);
    const totalDur = Math.round(clip.duration * fps) / fps;
    const st = f(Math.max(0, totalDur - fadeOutTx.duration));
    const col = (fadeOutTx.flashColor || '#000000').replace('#', '0x');
    filters.push(`fade=t=out:st=${st}:d=${d}:color=${col}`);
  }
  if (!filters.length) {
    graph.push(`${srcPad}null${dstPad}`);
    return;
  }
  graph.push(`${srcPad}${filters.join(',')},format=yuv420p${dstPad}`);
}
