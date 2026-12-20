import { useState } from 'react';
import {
  EFFECT_BLEND_MODES,
  EFFECT_COLORIZE_MODES,
  EFFECT_EASES,
  EFFECT_KEYFRAME_PARAMS,
  EFFECT_MIRROR_MODES,
  EFFECT_PARAM_BOUNDS,
  EFFECT_PRESET_MAP,
  HARD_MAX_FLASH_HZ,
  MAX_SAFE_FLASH_HZ,
  defaultEffectParams,
  evaluateEffectAtTime,
} from '../../../../shared/edl/effects.mjs';
import { KEYFRAME_EASES, evaluateKeyframeTrack } from '../../../../shared/edl/keyframes.mjs';
import { clamp, duplicateEffectItem, editTimeline } from './timeline.js';
import { Button } from '../ui/Surfaces.jsx';

const KF_MATCH_EPS = 0.04;

const PARAM_META = Object.freeze({
  intensity: { label: 'Intensity', unit: '%', step: 1 },
  blend: { label: 'Blend', unit: '%', step: 1 },
  speed: { label: 'Anim speed', unit: 'x', step: 0.05 },
  frequency: { label: 'Frequency', unit: 'Hz', step: 0.1 },
  amplitude: { label: 'Amplitude', unit: 'px', step: 1 },
  zoom: { label: 'Zoom', unit: 'x', step: 0.02 },
  rotation: { label: 'Angle', unit: '°', step: 1 },
  radius: { label: 'Radius', unit: 'px', step: 1 },
  threshold: { label: 'Threshold', unit: '%', step: 1 },
  flashIntensity: { label: 'Flash', unit: '%', step: 1 },
  rgbOffset: { label: 'RGB split', unit: 'px', step: 1 },
  distortion: { label: 'Distortion', unit: '%', step: 1 },
  grainSize: { label: 'Grain size', unit: '', step: 0.5 },
  pixelSize: { label: 'Block/line', unit: 'px', step: 1 },
  trailLength: { label: 'Trail len', unit: 'f', step: 1 },
  decay: { label: 'Decay', unit: '', step: 0.02 },
  colorize: { label: 'Tint amt', unit: '%', step: 1 },
  falloff: { label: 'Falloff', unit: '%', step: 1 },
  fadeIn: { label: 'Fade in', unit: 's', step: 0.05 },
  fadeOut: { label: 'Fade out', unit: 's', step: 0.05 },
});

// Session-local clipboard for copy/paste effect settings across items of the same preset
let copiedEffectSettings = null;

export default function EffectInspector({
  clip,
  edl,
  ui,
  store,
  locked,
  applyAction,
  commitCurrentEdl,
  cancelAdjustment,
  numInputProps,
}) {
  const [hasClipboard, setHasClipboard] = useState(Boolean(copiedEffectSettings));
  const [localError, setLocalError] = useState('');
  const preset = EFFECT_PRESET_MAP.get(clip.type);
  const defaults = defaultEffectParams(clip.type);
  const localTime = clamp(ui.playhead - clip.start, 0, clip.duration);
  const evaluated = evaluateEffectAtTime({ ...clip, enabled: true }, localTime);
  const effectiveParams = evaluated?.params ?? { ...defaults, ...(clip.params ?? {}) };

  function updateParams(patch, { preview = false } = {}) {
    setLocalError('');
    applyAction({ type: 'effect', params: patch }, { preview });
  }

  function toggleEnabled() {
    setLocalError('');
    applyAction({ type: 'effect', enabled: clip.enabled === false });
  }

  function handleDuplicate() {
    const res = duplicateEffectItem(edl, clip.id);
    if (res.error) {
      setLocalError(res.error);
      return;
    }
    setLocalError('');
    ui.change(res.edl);
    ui.select(res.item.id);
  }

  function handleCopySettings() {
    copiedEffectSettings = {
      type: clip.type,
      params: structuredClone(clip.params ?? {}),
      keyframes: clip.keyframes ? structuredClone(clip.keyframes) : undefined,
    };
    setHasClipboard(true);
    setLocalError('');
  }

  function handlePasteSettings() {
    if (!copiedEffectSettings) return;
    const baseEdl = store.getState()._undoBase ?? edl;
    const res = editTimeline(baseEdl, {
      id: clip.id,
      type: 'effect',
      params: copiedEffectSettings.params,
    });
    if (res.error) {
      setLocalError(res.error);
      return;
    }
    if (copiedEffectSettings.keyframes && copiedEffectSettings.type === clip.type) {
      const kfRes = editTimeline(res.edl, {
        id: clip.id,
        type: 'keyframes',
        keyframes: copiedEffectSettings.keyframes,
      });
      if (kfRes.edl) {
        setLocalError('');
        ui.change(kfRes.edl);
        return;
      }
    }
    setLocalError('');
    ui.change(res.edl);
  }

  function handleReset() {
    setLocalError('');
    const res = editTimeline(store.getState()._undoBase ?? edl, {
      id: clip.id,
      type: 'effect',
      params: null,
    });
    if (res.error) {
      setLocalError(res.error);
      return;
    }
    const clearKf = editTimeline(res.edl, { id: clip.id, type: 'keyframes', keyframes: {} });
    ui.change(clearKf.edl || res.edl);
  }

  function setParamKeyframe(param, nextValue, nextEase, { preview = false } = {}) {
    const currentKf = { ...(clip.keyframes ?? {}) };
    const existing = [...(currentKf[param] ?? [])];
    const [min, max] = EFFECT_PARAM_BOUNDS[param];
    const val = clamp(Number(nextValue), min, max);
    if (existing.length === 0 && nextEase === undefined) {
      updateParams({ [param]: val }, { preview });
      return;
    }
    const idx = existing.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
    if (idx >= 0) {
      const prev = existing[idx];
      existing[idx] = { t: prev.t, v: val, ease: nextEase ?? prev.ease ?? 'linear' };
    } else {
      const prevEase = [...existing].reverse().find(kf => kf.t < localTime)?.ease ?? 'linear';
      existing.push({ t: Number(localTime.toFixed(4)), v: val, ease: nextEase ?? prevEase });
      existing.sort((a, b) => a.t - b.t);
    }
    currentKf[param] = existing;
    applyAction({ type: 'keyframes', keyframes: currentKf }, { preview });
  }

  function toggleParamKeyframe(param) {
    const currentKf = { ...(clip.keyframes ?? {}) };
    const existing = [...(currentKf[param] ?? [])];
    const idx = existing.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
    if (idx >= 0) {
      existing.splice(idx, 1);
      if (existing.length === 0) delete currentKf[param];
      else currentKf[param] = existing;
    } else {
      const baseVal = clip.params?.[param] ?? defaults[param];
      const val = existing.length > 0 ? evaluateKeyframeTrack(existing, localTime, baseVal) : baseVal;
      existing.push({ t: Number(localTime.toFixed(4)), v: Number(val.toFixed(3)), ease: 'linear' });
      existing.sort((a, b) => a.t - b.t);
      currentKf[param] = existing;
    }
    applyAction({ type: 'keyframes', keyframes: currentKf });
  }

  function jumpSibling(param, dir) {
    const frames = clip.keyframes?.[param] ?? [];
    const target = dir < 0
      ? [...frames].reverse().find(kf => kf.t < localTime - KF_MATCH_EPS)
      : frames.find(kf => kf.t > localTime + KF_MATCH_EPS);
    if (target) ui.seek(clamp(clip.start + target.t, clip.start, clip.start + clip.duration));
  }

  const controls = preset?.controls ?? ['intensity', 'blend', 'fadeIn', 'fadeOut'];
  const numericParams = controls.filter(k => Object.hasOwn(EFFECT_PARAM_BOUNDS, k));
  const rawFlashHz = preset?.isFlash
    ? (effectiveParams.frequency ?? 2) * (effectiveParams.speed ?? 1)
    : 0;

  return (
    <section className="clip-inspector" aria-label="Effect inspector">
      <div className="clip-inspector-head">
        <h2>Effect · {preset?.label || clip.type}</h2>
        <span className="clip-inspector-meta">
          {clip.start.toFixed(2)}s – {(clip.start + clip.duration).toFixed(2)}s ({clip.duration.toFixed(2)}s)
          {clip.enabled === false ? ' · Disabled' : ''}
        </span>
        <div className="clip-inspector-tabs">
          <Button type="button" variant="secondary" disabled={locked} aria-pressed={clip.enabled !== false} onClick={toggleEnabled}>
            {clip.enabled === false ? 'Enable' : 'Disable'}
          </Button>
          <Button type="button" variant="secondary" disabled={locked} onClick={handleDuplicate}>
            Duplicate
          </Button>
          <Button type="button" variant="secondary" disabled={locked} onClick={handleCopySettings}>
            Copy
          </Button>
          <Button type="button" variant="secondary" disabled={locked || !hasClipboard} onClick={handlePasteSettings}>
            Paste
          </Button>
          <Button type="button" variant="secondary" disabled={locked} onClick={handleReset}>
            Reset
          </Button>
          <Button type="button" variant="secondary" disabled={locked} onClick={() => {
            if (applyAction({ type: 'delete' })) ui.select(null);
          }}>
            Delete
          </Button>
        </div>
      </div>

      {preset?.isFlash && (
        <p role="note" style={{ fontSize: '0.8rem', margin: 0 }}>
          Flashing effect warning: effective pulse rate capped at {MAX_SAFE_FLASH_HZ} Hz for safe output (requested {Math.min(HARD_MAX_FLASH_HZ, rawFlashHz).toFixed(1)} Hz).
        </p>
      )}
      {localError && <p role="alert" className="clip-inspector-error">{localError}</p>}

      <fieldset disabled={locked} className="clip-inspector-panel" aria-label="Effect parameters">
        <legend>Parameters (Local {localTime.toFixed(2)}s)</legend>
        <div className="clip-keyframes-list">
          {numericParams.map((param) => {
            const meta = PARAM_META[param] || { label: param, unit: '', step: 1 };
            const [min, max] = EFFECT_PARAM_BOUNDS[param];
            const kfSupported = EFFECT_KEYFRAME_PARAMS.includes(param);
            const frames = kfSupported ? (clip.keyframes?.[param] ?? []) : [];
            const val = Number((effectiveParams[param] ?? defaults[param] ?? min).toFixed(2));
            const atIdx = frames.findIndex(kf => Math.abs(kf.t - localTime) <= KF_MATCH_EPS);
            const atKf = atIdx >= 0;
            const activeKf = atKf ? frames[atIdx] : [...frames].reverse().find(kf => kf.t <= localTime);
            const hasPrev = frames.some(kf => kf.t < localTime - KF_MATCH_EPS);
            const hasNext = frames.some(kf => kf.t > localTime + KF_MATCH_EPS);
            return (
              <div key={param} className="clip-kf-row">
                <label htmlFor={`fx-${param}`}>{meta.label}</label>
                <input
                  id={`fx-${param}`}
                  type="range"
                  min={min}
                  max={max}
                  step={meta.step}
                  value={val}
                  onChange={e => (kfSupported && frames.length > 0
                    ? setParamKeyframe(param, Number(e.target.value), undefined, { preview: true })
                    : updateParams({ [param]: Number(e.target.value) }, { preview: true }))}
                  onPointerCancel={cancelAdjustment}
                  onPointerUp={commitCurrentEdl}
                  onKeyUp={commitCurrentEdl}
                  onBlur={commitCurrentEdl}
                />
                <input
                  aria-label={`${meta.label} value`}
                  type="number"
                  min={min}
                  max={max}
                  step={meta.step}
                  {...numInputProps(`fx-${param}`, val, min, max, (n) => (
                    kfSupported && frames.length > 0
                      ? setParamKeyframe(param, n, undefined, { preview: false })
                      : updateParams({ [param]: n }, { preview: false })
                  ))}
                />
                <span className="clip-kf-unit">{meta.unit}</span>
                {kfSupported ? (
                  <div className="clip-kf-actions">
                    <button type="button" aria-label={`Previous ${meta.label} keyframe`} disabled={!hasPrev} onClick={() => jumpSibling(param, -1)}>◀</button>
                    <button type="button" aria-label={`${atKf ? 'Remove' : 'Add'} ${meta.label} keyframe`} aria-pressed={atKf} onClick={() => toggleParamKeyframe(param)}>{atKf ? '◆' : '◇'}</button>
                    <button type="button" aria-label={`Next ${meta.label} keyframe`} disabled={!hasNext} onClick={() => jumpSibling(param, 1)}>▶</button>
                    <select aria-label={`${meta.label} ease`} disabled={frames.length === 0} value={activeKf?.ease ?? 'linear'} onChange={e => setParamKeyframe(param, val, e.target.value)}>
                      {KEYFRAME_EASES.map(ease => <option key={ease} value={ease}>{ease}</option>)}
                    </select>
                  </div>
                ) : <span />}
              </div>
            );
          })}
        </div>

        <div className="clip-inspector-row" style={{ marginTop: '0.4rem' }}>
          {controls.includes('flashColor') && (
            <label>
              Color{' '}
              <input
                type="color"
                aria-label="Effect tint or flash color"
                value={effectiveParams.flashColor || '#ffffff'}
                onChange={e => updateParams({ flashColor: e.target.value })}
              />
            </label>
          )}
          {controls.includes('direction') && (
            <label>
              Direction{' '}
              <select
                aria-label="Effect direction"
                value={effectiveParams.direction || defaults.direction || 'horizontal'}
                onChange={e => updateParams({ direction: e.target.value })}
              >
                {(preset?.allowedDirections ?? ['horizontal', 'vertical', 'diagonal']).map(d => (
                  <option key={d} value={d}>{d}</option>
                ))}
              </select>
            </label>
          )}
          {controls.includes('tintMode') && (
            <label>
              Colorize mode{' '}
              <select
                aria-label="Colorize mode"
                value={effectiveParams.tintMode || 'animated'}
                onChange={e => updateParams({ tintMode: e.target.value })}
              >
                {EFFECT_COLORIZE_MODES.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
          )}
          {controls.includes('mirrorMode') && (
            <label>
              Mirror mode{' '}
              <select
                aria-label="Mirror mode"
                value={effectiveParams.mirrorMode || 'horizontal'}
                onChange={e => updateParams({ mirrorMode: e.target.value })}
              >
                {EFFECT_MIRROR_MODES.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </label>
          )}
          <label>
            Blend mode{' '}
            <select
              aria-label="Effect blend mode"
              value={effectiveParams.blendMode || 'normal'}
              onChange={e => updateParams({ blendMode: e.target.value })}
            >
              {EFFECT_BLEND_MODES.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          <label>
            In ease{' '}
            <select
              aria-label="Effect entrance easing"
              value={effectiveParams.easeIn || 'easeOut'}
              onChange={e => updateParams({ easeIn: e.target.value })}
            >
              {EFFECT_EASES.map(e => <option key={e} value={e}>{e}</option>)}
            </select>
          </label>
          <label>
            Out ease{' '}
            <select
              aria-label="Effect exit easing"
              value={effectiveParams.easeOut || 'easeIn'}
              onChange={e => updateParams({ easeOut: e.target.value })}
            >
              {EFFECT_EASES.map(e => <option key={e} value={e}>{e}</option>)}
            </select>
          </label>
        </div>
      </fieldset>
    </section>
  );
}
