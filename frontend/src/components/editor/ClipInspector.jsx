import { useMemo, useRef, useState } from 'react';
import {
  IDENTITY_TRANSFORM,
  KEYFRAME_EASES,
  KEYFRAME_PROPERTIES,
  TRANSFORM_BOUNDS,
  VOLUME_BOUNDS,
  evaluateClipTransform,
  evaluateKeyframeTrack,
} from '../../../../shared/edl/keyframes.mjs';
import {
  MAX_CLIP_VOLUME,
  MIN_CLIP_VOLUME,
} from '../../../../shared/edl/audio.mjs';
import {
  MAX_CLIP_SPEED,
  MAX_CURVE_POINTS,
  MIN_CLIP_SPEED,
  compileClipTiming,
  evaluateRawCurveSpeed,
  normalizeSpeedCurve,
  outputTimeToSourceTime,
} from '../../../../shared/edl/timing.mjs';
import { clamp, editTimeline, extractAudioFromClip, toggleClipLink } from './timeline.js';
import { Button } from '../ui/Surfaces.jsx';
import ColorGradingPanel from './ColorGradingPanel.jsx';
import TransitionPanel from './TransitionPanel.jsx';
import EffectInspector from './EffectInspector.jsx';

const SPEED_PRESETS = [0.25, 0.5, 1, 2, 4, 8];
const KF_MATCH_EPS = 0.04;

function propertyBounds(prop) {
  return prop === 'volume' ? VOLUME_BOUNDS : TRANSFORM_BOUNDS[prop];
}

const PROP_META = {
  scale: { label: 'Scale', unit: 'x', step: 0.05 },
  x: { label: 'Pos X', unit: 'px', step: 5 },
  y: { label: 'Pos Y', unit: 'px', step: 5 },
  rotation: { label: 'Rotation', unit: '°', step: 1 },
  opacity: { label: 'Opacity', unit: '', step: 0.05 },
};

const SVG_W = 320;
const SVG_H = 132;
const PAD_X = 14;
const PAD_Y = 12;

function speedToY(v) {
  const minL = Math.log2(MIN_CLIP_SPEED);
  const maxL = Math.log2(MAX_CLIP_SPEED);
  const norm = (Math.log2(clamp(v, MIN_CLIP_SPEED, MAX_CLIP_SPEED)) - minL) / (maxL - minL);
  return PAD_Y + (1 - norm) * (SVG_H - PAD_Y * 2);
}

function yToSpeed(y) {
  const minL = Math.log2(MIN_CLIP_SPEED);
  const maxL = Math.log2(MAX_CLIP_SPEED);
  const norm = 1 - clamp((y - PAD_Y) / (SVG_H - PAD_Y * 2), 0, 1);
  return Number((2 ** (minL + norm * (maxL - minL))).toFixed(2));
}

function timeToX(t, span) {
  const safeSpan = Math.max(1e-4, span);
  return PAD_X + clamp(t / safeSpan, 0, 1) * (SVG_W - PAD_X * 2);
}

function xToTime(x, span) {
  const norm = clamp((x - PAD_X) / (SVG_W - PAD_X * 2), 0, 1);
  return Number((norm * span).toFixed(3));
}

function buildCurvePath(curve, span) {
  const steps = 48;
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const t = (i / steps) * span;
    const v = evaluateRawCurveSpeed(curve, t, span);
    pts.push(`${i === 0 ? 'M' : 'L'}${timeToX(t, span).toFixed(1)},${speedToY(v).toFixed(1)}`);
  }
  return pts.join(' ');
}

function makeRampCurve(sourceSpan, speeds) {
  const n = speeds.length - 1;
  return {
    ease: 'easeInOut',
    points: speeds.map((v, i) => ({ t: i === n ? sourceSpan : sourceSpan * i / n, v })),
  };
}

export default function ClipInspector({ edl, ui, store, locked }) {
  const targetClipId = ui.selectedId || ui.selectedTransitionBoundaryId;
  let clipTrack = null;
  let clip = null;
  for (const t of edl.tracks) {
    if (t.type !== 'video' && t.type !== 'audio' && t.type !== 'effect') continue;
    const found = t.items.find(item => item.id === targetClipId);
    if (found) {
      clipTrack = t;
      clip = found;
      break;
    }
  }

  const [selectedPointIdx, setSelectedPointIdx] = useState(0);
  const [draftNums, setDraftNums] = useState({});
  const [error, setError] = useState('');
  const curveDragRef = useRef(null);
  const svgRef = useRef(null);

  const isEffect = clipTrack?.type === 'effect';
  const sourceSpan = clip && !isEffect ? clip.out - clip.in : 1;
  const isCurve = Boolean(!isEffect && clip?.speedCurve);
  const currentSpeed = clip?.speed ?? 1;
  const normalizedCurve = useMemo(() => (
    !isEffect && clip?.speedCurve ? normalizeSpeedCurve(clip.speedCurve, sourceSpan) : null
  ), [isEffect, clip?.speedCurve, sourceSpan]);

  if (!clip) {
    return (
      <section className="clip-inspector" aria-label="Clip inspector">
        <h2>Clip controls</h2>
        <p className="clip-inspector-empty">Select a video, audio, or effect item on the timeline to adjust speed, audio, effects, or keyframe animations.</p>
      </section>
    );
  }

  function applyAction(action, { preview = false } = {}) {
    const res = editTimeline(store.getState()._undoBase ?? edl, { id: clip.id, ...action });
    if (res.error) {
      setError(res.error);
      return false;
    }
    setError('');
    if (res.edl) {
      if (preview) ui.previewChange(res.edl);
      else ui.change(res.edl);
    }
    return true;
  }

  function cancelAdjustment() {
    curveDragRef.current = null;
    const state = store.getState();
    if (state.adjusting) state.change(state._undoBase);
  }

  function commitCurrentEdl() {
    const s = store.getState();
    if (s.adjusting && s.edl) ui.change(s.edl);
  }

  function numInputProps(key, committedVal, min, max, onValid) {
    return {
      value: Object.hasOwn(draftNums, key) ? draftNums[key] : committedVal,
      onChange: (e) => {
        const raw = e.target.value;
        setDraftNums(prev => ({ ...prev, [key]: raw }));
        if (raw === '' || raw === '-') return;
        const n = Number(raw);
        if (Number.isFinite(n) && n >= min && n <= max) onValid(n);
      },
      onBlur: () => setDraftNums(prev => {
        if (!Object.hasOwn(prev, key)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      }),
    };
  }

  if (isEffect) {
    return (
      <EffectInspector
        clip={clip}
        edl={edl}
        ui={ui}
        store={store}
        locked={locked}
        applyAction={applyAction}
        commitCurrentEdl={commitCurrentEdl}
        cancelAdjustment={cancelAdjustment}
        numInputProps={numInputProps}
      />
    );
  }

  const isVideo = clipTrack.type === 'video';
  const audioTracks = edl.tracks.filter(t => t.type === 'audio');
  const hasPartner = isVideo
    ? edl.tracks.some(t => t.type === 'audio' && t.items.some(c => c.detachedFromId === clip.id))
    : Boolean(clip.detachedFromId) && edl.tracks.some(t => t.type === 'video' && t.items.some(c => c.id === clip.detachedFromId));

  const inClipRange = ui.playhead >= clip.start - 1e-4 && ui.playhead <= clip.start + clip.duration + 1e-4;
  const localTime = clamp(ui.playhead - clip.start, 0, clip.duration);
  const evaluated = isVideo ? evaluateClipTransform(clip, localTime) : null;
  const baseVol = clamp(clip.volume ?? 1, MIN_CLIP_VOLUME, MAX_CLIP_VOLUME);
  const volFrames = clip.keyframes?.volume ?? [];
  const evaluatedVolume = volFrames.length > 0
    ? clamp(evaluateKeyframeTrack(volFrames, localTime, baseVol), MIN_CLIP_VOLUME, MAX_CLIP_VOLUME)
    : baseVol;
  const activeSourceOffset = inClipRange ? outputTimeToSourceTime(clip, ui.playhead).sourceTime - clip.in : 0;

  function switchSpeedMode(mode) {
    if (mode === 'normal') {
      const nextSpeed = normalizedCurve
        ? clamp(Number((sourceSpan / clip.duration).toFixed(2)), MIN_CLIP_SPEED, MAX_CLIP_SPEED)
        : currentSpeed;
      applyAction({ type: 'speed', speed: nextSpeed });
      return;
    }
    if (!isCurve) {
      const v = clamp(currentSpeed, MIN_CLIP_SPEED, MAX_CLIP_SPEED);
      applyAction({
        type: 'speedCurve',
        speedCurve: { ease: 'linear', points: [{ t: 0, v }, { t: Number(sourceSpan.toFixed(4)), v }] },
      });
      setSelectedPointIdx(0);
    }
  }

  function updateCurve(nextCurve, { preview = false } = {}) {
    return applyAction({ type: 'speedCurve', speedCurve: nextCurve }, { preview });
  }

  function updatePoint(idx, nextT, nextV, { preview = false } = {}) {
    if (!normalizedCurve) return;
    const pts = normalizedCurve.points.map(p => ({ ...p }));
    if (idx < 0 || idx >= pts.length) return;
    const minT = idx === 0 ? 0 : pts[idx - 1].t + 0.01;
    const maxT = idx === pts.length - 1 ? sourceSpan : pts[idx + 1].t - 0.01;
    pts[idx] = {
      t: idx === 0 ? 0 : idx === pts.length - 1 ? sourceSpan : clamp(Number(nextT.toFixed(3)), minT, maxT),
      v: clamp(Number(nextV.toFixed(2)), MIN_CLIP_SPEED, MAX_CLIP_SPEED),
    };
    updateCurve({ ease: normalizedCurve.ease, points: pts }, { preview });
  }

  function handleCurvePointerDown(event, idx) {
    if (locked || !normalizedCurve) return;
    event.stopPropagation();
    event.preventDefault();
    setSelectedPointIdx(idx);
    event.currentTarget.setPointerCapture?.(event.pointerId);
    curveDragRef.current = { idx, pointerId: event.pointerId, baseCurve: normalizedCurve };
  }

  function svgCoords(clientX, clientY) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const x = ((clientX - rect.left) / rect.width) * SVG_W;
    const y = ((clientY - rect.top) / rect.height) * SVG_H;
    return { x, y, t: xToTime(x, sourceSpan), v: yToSpeed(y) };
  }

  function handleCurvePointerMove(event) {
    const drag = curveDragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const pos = svgCoords(event.clientX, event.clientY);
    if (!pos) return;
    updatePoint(drag.idx, pos.t, pos.v, { preview: true });
  }

  function handleCurvePointerUp(event) {
    const drag = curveDragRef.current;
    if (!drag || event.pointerId !== drag.pointerId) return;
    curveDragRef.current = null;
    const pos = svgCoords(event.clientX, event.clientY);
    if (pos) updatePoint(drag.idx, pos.t, pos.v, { preview: false });
    else commitCurrentEdl();
  }

  function handleSvgClick(event) {
    if (locked || !normalizedCurve || curveDragRef.current) return;
    if (event.target.closest?.('[data-curve-point]')) return;
    if (normalizedCurve.points.length >= MAX_CURVE_POINTS) {
      setError(`Maximum ${MAX_CURVE_POINTS} speed curve points allowed.`);
      return;
    }
    const pos = svgCoords(event.clientX, event.clientY);
    if (!pos) return;
    const pts = normalizedCurve.points.map(p => ({ ...p }));
    const tooClose = pts.findIndex(p => Math.abs(p.t - pos.t) < 0.02);
    if (tooClose >= 0) {
      setSelectedPointIdx(tooClose);
      return;
    }
    pts.push({ t: pos.t, v: pos.v });
    pts.sort((a, b) => a.t - b.t);
    const newIdx = pts.findIndex(p => p.t === pos.t && p.v === pos.v);
    if (updateCurve({ ease: normalizedCurve.ease, points: pts })) {
      setSelectedPointIdx(Math.max(0, newIdx));
    }
  }

  function deleteCurvePoint(idx) {
    if (!normalizedCurve || normalizedCurve.points.length <= 2) return;
    if (idx <= 0 || idx >= normalizedCurve.points.length - 1) return;
    const pts = normalizedCurve.points.filter((_, i) => i !== idx);
    updateCurve({ ease: normalizedCurve.ease, points: pts });
    setSelectedPointIdx(Math.max(0, idx - 1));
  }

  function setKeyframeAtCurrent(prop, nextValue, nextEase, { preview = false } = {}) {
    const currentKf = { ...(clip.keyframes ?? {}) };
    const existing = [...(currentKf[prop] ?? [])];
    const [min, max] = propertyBounds(prop);
    const clampedVal = clamp(Number(nextValue), min, max);

    if (existing.length === 0 && nextEase === undefined) {
      if (prop === 'volume') {
        applyAction({ type: 'audio', volume: clampedVal }, { preview });
      } else {
        applyAction({ type: 'transform', transform: { ...(clip.transform ?? IDENTITY_TRANSFORM), [prop]: clampedVal } }, { preview });
      }
      return;
    }

    const matchIdx = existing.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
    if (matchIdx >= 0) {
      const prev = existing[matchIdx];
      existing[matchIdx] = {
        t: prev.t,
        v: clampedVal,
        ease: nextEase ?? prev.ease ?? 'linear',
        ...(nextEase === undefined && prev.easeRange && { easeRange: prev.easeRange }),
      };
    } else {
      const prevEase = [...existing].reverse().find(kf => kf.t < localTime)?.ease ?? 'linear';
      existing.push({ t: Number(localTime.toFixed(4)), v: clampedVal, ease: nextEase ?? prevEase });
      existing.sort((a, b) => a.t - b.t);
    }
    currentKf[prop] = existing;
    applyAction({ type: 'keyframes', keyframes: currentKf }, { preview });
  }

  function toggleKeyframe(prop) {
    const currentKf = { ...(clip.keyframes ?? {}) };
    const existing = [...(currentKf[prop] ?? [])];
    const matchIdx = existing.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
    if (matchIdx >= 0) {
      existing.splice(matchIdx, 1);
      if (existing.length > 0) currentKf[prop] = existing;
      else delete currentKf[prop];
      applyAction({ type: 'keyframes', keyframes: currentKf });
    } else {
      const val = prop === 'volume' ? evaluatedVolume : evaluated[prop];
      existing.push({ t: Number(localTime.toFixed(4)), v: Number(val.toFixed(4)), ease: 'linear' });
      existing.sort((a, b) => a.t - b.t);
      currentKf[prop] = existing;
      applyAction({ type: 'keyframes', keyframes: currentKf });
    }
  }

  function handleExtractAudio() {
    const baseEdl = store.getState()._undoBase ?? edl;
    const usedIds = new Set(baseEdl.tracks.flatMap(t => t.items.map(i => i.id)));
    let n = 1;
    let candidate = `aud_${clip.id}`;
    while (usedIds.has(candidate)) candidate = `aud_${clip.id}_${++n}`;
    const res = extractAudioFromClip(baseEdl, clip.id, candidate);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    ui.change(res.edl);
    store.setState({ selectedId: res.extractedClip.id });
  }

  function handleToggleLink() {
    const baseEdl = store.getState()._undoBase ?? edl;
    const res = toggleClipLink(baseEdl, clip.id);
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    ui.change(res.edl);
  }

  function jumpSiblingKeyframe(prop, direction) {
    const frames = clip.keyframes?.[prop] ?? [];
    if (!frames.length) return;
    const target = direction < 0
      ? [...frames].reverse().find(kf => kf.t < localTime - KF_MATCH_EPS)
      : frames.find(kf => kf.t > localTime + KF_MATCH_EPS);
    if (target) ui.seek(clamp(clip.start + target.t, clip.start, clip.start + clip.duration));
  }

  const safePointIdx = normalizedCurve ? Math.min(selectedPointIdx, normalizedCurve.points.length - 1) : 0;
  const selectedPoint = normalizedCurve?.points[safePointIdx] ?? null;
  const compiledCheck = (() => {
    try { return compileClipTiming(clip); } catch { return null; }
  })();

  return (
    <section className="clip-inspector" aria-label="Clip inspector">
      <div className="clip-inspector-head">
        <h2>Clip controls · {clip.id}</h2>
        <span className="clip-inspector-meta" data-testid="clip-duration-readout">
          Source {sourceSpan.toFixed(2)}s → Output {clip.duration.toFixed(2)}s
          {compiledCheck?.isVariable ? ` (${compiledCheck.segments.length} segs)` : ''}
        </span>
        <div className="clip-inspector-tabs">
          {isVideo && !clip.audioDetached && (
            <Button type="button" variant="secondary" disabled={locked} onClick={handleExtractAudio}>
              Extract audio
            </Button>
          )}
          {(hasPartner || clip.linkGroupId) && (
            <Button type="button" variant="secondary" disabled={locked} onClick={handleToggleLink} aria-pressed={Boolean(clip.linkGroupId)}>
              {clip.linkGroupId ? 'Unlink audio' : 'Link audio'}
            </Button>
          )}
        </div>
      </div>
      {error && <p role="alert" className="clip-inspector-error">{error}</p>}

      <div className="clip-inspector-grid">
        <fieldset disabled={locked} className="clip-inspector-panel" aria-label="Speed controls">
          <legend>Speed</legend>
          <div className="clip-inspector-tabs">
            <Button type="button" variant={!isCurve ? 'primary' : 'secondary'} aria-pressed={!isCurve}
              onClick={() => switchSpeedMode('normal')}>Normal</Button>
            <Button type="button" variant={isCurve ? 'primary' : 'secondary'} aria-pressed={isCurve}
              onClick={() => switchSpeedMode('curve')}>Custom Curve</Button>
            <Button type="button" variant="secondary"
              disabled={!isCurve && currentSpeed === 1}
              onClick={() => applyAction({ type: 'speed', speed: 1 })}>Reset 1x</Button>
          </div>

          {!isCurve ? (
            <div className="clip-speed-normal">
              <div className="clip-inspector-row">
                <label htmlFor="clip-speed-range">Speed</label>
                <input id="clip-speed-range" type="range" min={MIN_CLIP_SPEED} max={MAX_CLIP_SPEED} step={0.05}
                  value={currentSpeed}
                  onChange={e => applyAction({ type: 'speed', speed: Number(e.target.value) }, { preview: true })}
                  onPointerCancel={cancelAdjustment} onPointerUp={commitCurrentEdl}
                  onKeyUp={commitCurrentEdl}
                  onBlur={commitCurrentEdl}
                />
                <input aria-label="Speed multiplier" type="number" min={MIN_CLIP_SPEED} max={MAX_CLIP_SPEED} step={0.05}
                  {...numInputProps('speed', Number(currentSpeed.toFixed(2)), MIN_CLIP_SPEED, MAX_CLIP_SPEED,
                    n => applyAction({ type: 'speed', speed: n }, { preview: false }))}
                />
                <span>x</span>
              </div>
              <div className="clip-preset-row">
                {SPEED_PRESETS.map(p => (
                  <button key={p} type="button" aria-pressed={Math.abs(currentSpeed - p) < 0.01}
                    onClick={() => applyAction({ type: 'speed', speed: p })}>{p}x</button>
                ))}
              </div>
            </div>
          ) : (
            <div className="clip-speed-curve">
              <div className="clip-inspector-row">
                <label htmlFor="curve-ease">Curve ease</label>
                <select id="curve-ease" value={normalizedCurve.ease}
                  onChange={e => updateCurve({ ease: e.target.value, points: normalizedCurve.points })}>
                  <option value="linear">linear</option>
                  <option value="easeInOut">easeInOut</option>
                </select>
                <button type="button" onClick={() => updateCurve(makeRampCurve(sourceSpan, [1, 0.5, 1]))}>Dip</button>
                <button type="button" onClick={() => updateCurve(makeRampCurve(sourceSpan, [0.5, 2, 0.5]))}>Hero</button>
                <button type="button" onClick={() => updateCurve(makeRampCurve(sourceSpan, [0.5, 4]))}>Ramp</button>
              </div>
              <svg ref={svgRef} viewBox={`0 0 ${SVG_W} ${SVG_H}`} className="speed-curve-svg"
                role="img" aria-label="Speed curve graph"
                onClick={handleSvgClick}
                onPointerMove={handleCurvePointerMove}
                onPointerUp={handleCurvePointerUp}
                onPointerCancel={cancelAdjustment}>
                {[0.25, 0.5, 1, 2, 4, 8].map(tick => (
                  <g key={tick}>
                    <line x1={PAD_X} x2={SVG_W - PAD_X} y1={speedToY(tick)} y2={speedToY(tick)} className="speed-curve-grid" />
                    <text x={2} y={speedToY(tick) + 3} className="speed-curve-label">{tick}x</text>
                  </g>
                ))}
                {inClipRange && (
                  <line x1={timeToX(activeSourceOffset, sourceSpan)} x2={timeToX(activeSourceOffset, sourceSpan)}
                    y1={PAD_Y} y2={SVG_H - PAD_Y} className="speed-curve-playhead" />
                )}
                <path d={buildCurvePath(normalizedCurve, sourceSpan)} className="speed-curve-path" fill="none" />
                {normalizedCurve.points.map((pt, i) => (
                  <circle key={`${i}-${pt.t}`} data-curve-point={i}
                    cx={timeToX(pt.t, sourceSpan)} cy={speedToY(pt.v)} r={i === safePointIdx ? 6 : 5}
                    className={i === safePointIdx ? 'speed-curve-point active' : 'speed-curve-point'}
                    onPointerDown={e => handleCurvePointerDown(e, i)}
                  />
                ))}
              </svg>
              {selectedPoint && (
                <div className="clip-inspector-row">
                  <span>Pt {safePointIdx + 1}/{normalizedCurve.points.length}</span>
                  <label>t(s)
                    <input aria-label="Curve point time" type="number" step={0.05}
                      min={safePointIdx === 0 ? 0 : normalizedCurve.points[safePointIdx - 1].t + 0.01}
                      max={safePointIdx === normalizedCurve.points.length - 1 ? sourceSpan : normalizedCurve.points[safePointIdx + 1].t - 0.01}
                      disabled={safePointIdx === 0 || safePointIdx === normalizedCurve.points.length - 1}
                      {...numInputProps(
                        `pt-t-${safePointIdx}`,
                        Number(selectedPoint.t.toFixed(2)),
                        safePointIdx === 0 ? 0 : normalizedCurve.points[safePointIdx - 1].t + 0.01,
                        safePointIdx === normalizedCurve.points.length - 1 ? sourceSpan : normalizedCurve.points[safePointIdx + 1].t - 0.01,
                        v => updatePoint(safePointIdx, v, selectedPoint.v),
                      )}
                    />
                  </label>
                  <label>Speed(x)
                    <input aria-label="Curve point speed" type="number" step={0.05}
                      min={MIN_CLIP_SPEED} max={MAX_CLIP_SPEED}
                      {...numInputProps(
                        `pt-v-${safePointIdx}`,
                        Number(selectedPoint.v.toFixed(2)),
                        MIN_CLIP_SPEED,
                        MAX_CLIP_SPEED,
                        v => updatePoint(safePointIdx, selectedPoint.t, v),
                      )}
                    />
                  </label>
                  <button type="button"
                    disabled={normalizedCurve.points.length <= 2 || safePointIdx === 0 || safePointIdx === normalizedCurve.points.length - 1}
                    onClick={() => deleteCurvePoint(safePointIdx)}>Delete point</button>
                </div>
              )}
            </div>
          )}
        </fieldset>

        <fieldset disabled={locked} className="clip-inspector-panel" aria-label="Audio controls">
          <legend>Audio</legend>
          {isVideo && clip.audioDetached ? (
            <p className="clip-inspector-empty">Audio detached to independent audio track.</p>
          ) : (() => {
            const atVolIdx = volFrames.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
            const atVolKf = atVolIdx >= 0;
            const activeVolKf = atVolKf ? volFrames[atVolIdx] : [...volFrames].reverse().find(kf => kf.t <= localTime);
            const hasPrevVol = volFrames.some(kf => kf.t < localTime - KF_MATCH_EPS);
            const hasNextVol = volFrames.some(kf => kf.t > localTime + KF_MATCH_EPS);
            const volVal = Number(evaluatedVolume.toFixed(2));
            return (
              <>
                <div className="clip-inspector-row">
                  <Button type="button" variant={clip.muted ? 'primary' : 'secondary'} aria-pressed={Boolean(clip.muted)}
                    onClick={() => applyAction({ type: 'audio', muted: !clip.muted })}>
                    {clip.muted ? 'Unmute clip' : 'Mute clip'}
                  </Button>
                  {!isVideo && audioTracks.length > 1 && (
                    <label>Track
                      <select aria-label="Clip audio track" value={clipTrack.id}
                        onChange={e => applyAction({ type: 'audio', targetTrackId: e.target.value, skipLink: true })}>
                        {audioTracks.map(t => <option key={t.id} value={t.id}>{t.name || t.id}</option>)}
                      </select>
                    </label>
                  )}
                  <Button type="button" variant="secondary"
                    disabled={!clip.muted && (clip.volume ?? 1) === 1 && !(clip.fadeIn > 0) && !(clip.fadeOut > 0) && volFrames.length === 0}
                    onClick={() => {
                      const nextKf = { ...(clip.keyframes ?? {}) };
                      delete nextKf.volume;
                      const res = editTimeline(store.getState()._undoBase ?? edl, {
                        id: clip.id, type: 'audio', volume: 1, muted: false, fadeIn: 0, fadeOut: 0,
                      });
                      if (!res.error) {
                        const resKf = editTimeline(res.edl, { id: clip.id, type: 'keyframes', keyframes: nextKf });
                        ui.change(resKf.error ? res.edl : resKf.edl);
                      }
                    }}>Reset audio</Button>
                </div>
                <div className="clip-kf-row">
                  <label htmlFor="clip-volume-range">Volume</label>
                  <input id="clip-volume-range" type="range" min={MIN_CLIP_VOLUME} max={MAX_CLIP_VOLUME} step={0.05}
                    value={evaluatedVolume}
                    onChange={e => setKeyframeAtCurrent('volume', Number(e.target.value), undefined, { preview: true })}
                    onPointerCancel={cancelAdjustment} onPointerUp={commitCurrentEdl}
                    onKeyUp={commitCurrentEdl}
                    onBlur={commitCurrentEdl}
                  />
                  <input aria-label="Volume multiplier" type="number" min={MIN_CLIP_VOLUME} max={MAX_CLIP_VOLUME} step={0.05}
                    {...numInputProps('vol', volVal, MIN_CLIP_VOLUME, MAX_CLIP_VOLUME,
                      n => setKeyframeAtCurrent('volume', n, undefined, { preview: false }))}
                  />
                  <span className="clip-kf-unit">{Math.round(evaluatedVolume * 100)}%</span>
                  <div className="clip-kf-actions">
                    <button type="button" aria-label="Previous Volume keyframe" disabled={!hasPrevVol}
                      onClick={() => jumpSiblingKeyframe('volume', -1)}>◀</button>
                    <button type="button" aria-label={`${atVolKf ? 'Remove' : 'Add'} Volume keyframe`}
                      aria-pressed={atVolKf} onClick={() => toggleKeyframe('volume')}>{atVolKf ? '◆' : '◇'}</button>
                    <button type="button" aria-label="Next Volume keyframe" disabled={!hasNextVol}
                      onClick={() => jumpSiblingKeyframe('volume', 1)}>▶</button>
                    <select aria-label="Volume ease" disabled={volFrames.length === 0}
                      value={activeVolKf?.ease ?? 'linear'}
                      onChange={e => setKeyframeAtCurrent('volume', evaluatedVolume, e.target.value)}>
                      {KEYFRAME_EASES.map(ease => <option key={ease} value={ease}>{ease}</option>)}
                    </select>
                  </div>
                </div>
                <div className="clip-inspector-row">
                  <label>Fade in (s)
                    <input aria-label="Fade in seconds" type="number" min={0} max={clip.duration} step={0.05}
                      {...numInputProps('fadeIn', Number((clip.fadeIn ?? 0).toFixed(2)), 0, clip.duration,
                        n => applyAction({ type: 'audio', fadeIn: n }))}
                    />
                  </label>
                  <label>Fade out (s)
                    <input aria-label="Fade out seconds" type="number" min={0} max={clip.duration} step={0.05}
                      {...numInputProps('fadeOut', Number((clip.fadeOut ?? 0).toFixed(2)), 0, clip.duration,
                        n => applyAction({ type: 'audio', fadeOut: n }))}
                    />
                  </label>
                </div>
              </>
            );
          })()}
        </fieldset>

        {isVideo && <fieldset disabled={locked} className="clip-inspector-panel" aria-label="Keyframe animation">
          <legend>Transform & Keyframes</legend>
          <div className="clip-inspector-row">
            <span>Clip time {localTime.toFixed(2)}s / {clip.duration.toFixed(2)}s</span>
            {!inClipRange && (
              <button type="button" onClick={() => ui.seek(clip.start)}>Jump to clip</button>
            )}
            <Button type="button" variant="secondary"
              disabled={!clip.keyframes && !clip.transform}
              onClick={() => applyAction({ type: 'transform', transform: { ...IDENTITY_TRANSFORM }, keyframes: {} })}>
              Reset transform
            </Button>
          </div>
          <div className="clip-keyframes-list">
            {KEYFRAME_PROPERTIES.map(prop => {
              const meta = PROP_META[prop];
              const [min, max] = TRANSFORM_BOUNDS[prop];
              const frames = clip.keyframes?.[prop] ?? [];
              const atIdx = frames.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
              const atKf = atIdx >= 0;
              const activeKf = atKf ? frames[atIdx] : [...frames].reverse().find(kf => kf.t <= localTime);
              const value = Number(evaluated[prop].toFixed(prop === 'rotation' || prop === 'x' || prop === 'y' ? 1 : 2));
              const hasPrev = frames.some(kf => kf.t < localTime - KF_MATCH_EPS);
              const hasNext = frames.some(kf => kf.t > localTime + KF_MATCH_EPS);
              return (
                <div key={prop} className="clip-kf-row">
                  <label htmlFor={`kf-${prop}`}>{meta.label}</label>
                  <input id={`kf-${prop}`} type="range" min={min} max={max} step={meta.step}
                    value={evaluated[prop]}
                    onChange={e => setKeyframeAtCurrent(prop, Number(e.target.value), undefined, { preview: true })}
                    onPointerCancel={cancelAdjustment} onPointerUp={commitCurrentEdl}
                    onKeyUp={commitCurrentEdl}
                    onBlur={commitCurrentEdl}
                  />
                  <input aria-label={`${meta.label} value`} type="number" min={min} max={max} step={meta.step}
                    {...numInputProps(`kf-${prop}`, value, min, max,
                      n => setKeyframeAtCurrent(prop, n, undefined, { preview: false }))}
                  />
                  <span className="clip-kf-unit">{meta.unit}</span>
                  <div className="clip-kf-actions">
                    <button type="button" aria-label={`Previous ${meta.label} keyframe`} disabled={!hasPrev}
                      onClick={() => jumpSiblingKeyframe(prop, -1)}>◀</button>
                    <button type="button" aria-label={`${atKf ? 'Remove' : 'Add'} ${meta.label} keyframe`}
                      aria-pressed={atKf} onClick={() => toggleKeyframe(prop)}>{atKf ? '◆' : '◇'}</button>
                    <button type="button" aria-label={`Next ${meta.label} keyframe`} disabled={!hasNext}
                      onClick={() => jumpSiblingKeyframe(prop, 1)}>▶</button>
                    <select aria-label={`${meta.label} ease`} disabled={frames.length === 0}
                      value={activeKf?.ease ?? 'linear'}
                      onChange={e => setKeyframeAtCurrent(prop, evaluated[prop], e.target.value)}>
                      {KEYFRAME_EASES.map(ease => <option key={ease} value={ease}>{ease}</option>)}
                    </select>
                  </div>
                </div>
              );
            })}
          </div>
        </fieldset>}
        {isVideo && (
          <TransitionPanel
            key={'tx_' + clip.id}
            clip={clip}
            clipTrack={clipTrack}
            edl={edl}
            ui={ui}
            store={store}
            locked={locked}
            applyAction={applyAction}
            commitCurrentEdl={commitCurrentEdl}
            cancelAdjustment={cancelAdjustment}
            numInputProps={numInputProps}
          />
        )}
        {isVideo && (
          <ColorGradingPanel
            key={clip.id}
            clip={clip}
            edl={edl}
            ui={ui}
            store={store}
            locked={locked}
            applyAction={applyAction}
            commitCurrentEdl={commitCurrentEdl}
            cancelAdjustment={cancelAdjustment}
            numInputProps={numInputProps}
          />
        )}
      </div>
    </section>
  );
}
