import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  COLOR_FILTER_PRESETS,
  COLOR_PARAM_BOUNDS,
  DEFAULT_COLOR_GRADE,
  clipHasColorGrading,
  normalizeClipColor,
} from '../../../../shared/edl/color.mjs';
import { Button } from '../ui/Surfaces.jsx';
import { applyColorToAllVideoClips } from './timeline.js';
import { renderColorThumbnailDataUrl } from './colorPreview.js';

const MANUAL_CONTROL_GROUPS = [
  {
    title: 'Light & Tone',
    items: [
      { key: 'exposure', label: 'Exposure', unit: 'EV', step: 0.05 },
      { key: 'brightness', label: 'Brightness', unit: '', step: 1 },
      { key: 'contrast', label: 'Contrast', unit: '', step: 1 },
      { key: 'highlights', label: 'Highlights', unit: '', step: 1 },
      { key: 'shadows', label: 'Shadows', unit: '', step: 1 },
    ],
  },
  {
    title: 'Color Balance',
    items: [
      { key: 'saturation', label: 'Saturation', unit: '', step: 1 },
      { key: 'vibrance', label: 'Vibrance', unit: '', step: 1 },
      { key: 'temperature', label: 'Temperature', unit: '', step: 1 },
      { key: 'tint', label: 'Tint', unit: '', step: 1 },
    ],
  },
  {
    title: 'Detail & Finish',
    items: [
      { key: 'sharpen', label: 'Sharpen', unit: '', step: 1 },
      { key: 'vignette', label: 'Vignette', unit: '', step: 1 },
    ],
  },
];

export default function ColorGradingPanel({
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
  const color = normalizeClipColor(clip.color);
  const isGraded = clipHasColorGrading(clip);
  const thumbs = useMemo(
    () => COLOR_FILTER_PRESETS.map(p => ({ ...p, thumbUrl: renderColorThumbnailDataUrl(p.id) })),
    [],
  );

  function setColorPatch(patch, { preview = false } = {}) {
    applyAction({ type: 'color', color: { ...color, ...patch } }, { preview });
  }

  function handleApplyToAll() {
    if (locked) return;
    const res = applyColorToAllVideoClips(edl, clip.color ?? DEFAULT_COLOR_GRADE);
    if (res.edl) ui.change(res.edl);
  }

  function handleCopy() {
    store.getState().setColorClipboard({ ...color });
  }

  function handlePaste() {
    const copied = store.getState().colorClipboard;
    if (!copied || locked) return;
    applyAction({ type: 'color', color: copied });
  }

  const compareOn = Boolean(ui.compareOriginal);
  const holdingRef = useRef(false);

  const stopHoldCompare = useCallback(() => {
    if (!holdingRef.current) return;
    holdingRef.current = false;
    store.getState().setCompareOriginal(false);
  }, [store]);

  const startHoldCompare = useCallback((event) => {
    if (event.button !== undefined && event.button !== 0) return;
    holdingRef.current = true;
    event.currentTarget?.setPointerCapture?.(event.pointerId);
    store.getState().setCompareOriginal(true);
  }, [store]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onGlobalRelease = () => stopHoldCompare();
    window.addEventListener('pointerup', onGlobalRelease);
    window.addEventListener('pointercancel', onGlobalRelease);
    window.addEventListener('blur', onGlobalRelease);
    return () => {
      window.removeEventListener('pointerup', onGlobalRelease);
      window.removeEventListener('pointercancel', onGlobalRelease);
      window.removeEventListener('blur', onGlobalRelease);
      stopHoldCompare();
    };
  }, [stopHoldCompare]);

  return (
    <fieldset disabled={locked} className="clip-inspector-panel color-grading-panel" aria-label="Color grading and filters">
      <legend>Filters & Color Grading</legend>
      <div className="color-toolbar">
        <button
          type="button"
          className="color-compare-btn"
          aria-pressed={compareOn}
          onClick={() => store.getState().setCompareOriginal(!compareOn)}
        >
          {compareOn ? 'Showing Original (Compare On)' : 'Before / After Compare'}
        </button>
        <button
          type="button"
          onPointerDown={startHoldCompare}
          onPointerUp={stopHoldCompare}
          onPointerCancel={stopHoldCompare}
          onLostPointerCapture={stopHoldCompare}
          onBlur={stopHoldCompare}
          onKeyDown={(e) => {
            if ((e.code === 'Space' || e.code === 'Enter') && !e.repeat) {
              holdingRef.current = true;
              store.getState().setCompareOriginal(true);
            }
          }}
          onKeyUp={(e) => {
            if (e.code === 'Space' || e.code === 'Enter') stopHoldCompare();
          }}
        >
          Hold to view original
        </button>
        <Button type="button" variant="secondary" onClick={handleCopy}>Copy color</Button>
        <Button type="button" variant="secondary" disabled={!ui.colorClipboard} onClick={handlePaste}>Paste color</Button>
        <Button type="button" variant="secondary" onClick={handleApplyToAll}>Apply to all clips</Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!isGraded && color.preset === 'none'}
          onClick={() => applyAction({ type: 'color', color: null })}
        >
          Reset color
        </Button>
      </div>

      <div className="color-preset-section">
        <div className="clip-inspector-row">
          <span>Filter presets ({COLOR_FILTER_PRESETS.length - 1} + Original)</span>
          {color.preset !== 'none' && (
            <button type="button" onClick={() => setColorPatch({ preset: 'none' })}>
              Remove filter
            </button>
          )}
        </div>
        <div className="color-preset-grid" role="group" aria-label="Color filter presets">
          {thumbs.map(preset => (
            <button
              key={preset.id}
              type="button"
              className="color-preset-card"
              data-preset-id={preset.id}
              aria-pressed={color.preset === preset.id}
              onClick={() => setColorPatch({ preset: preset.id })}
            >
              {preset.thumbUrl
                ? <img src={preset.thumbUrl} alt="" width={56} height={36} className="color-preset-thumb" />
                : <span className="color-preset-thumb color-preset-thumb-fallback" aria-hidden="true">{preset.label[0]}</span>}
              <span className="color-preset-name">{preset.label}</span>
            </button>
          ))}
        </div>
        <div className="clip-kf-row">
          <label htmlFor="color-intensity">Intensity</label>
          <input
            id="color-intensity"
            type="range"
            min={COLOR_PARAM_BOUNDS.intensity[0]}
            max={COLOR_PARAM_BOUNDS.intensity[1]}
            step={1}
            disabled={locked || color.preset === 'none'}
            value={color.intensity}
            onChange={e => setColorPatch({ intensity: Number(e.target.value) }, { preview: true })}
            onPointerCancel={cancelAdjustment}
            onPointerUp={commitCurrentEdl}
            onKeyUp={commitCurrentEdl}
            onBlur={commitCurrentEdl}
          />
          <input
            aria-label="Filter intensity value"
            type="number"
            min={COLOR_PARAM_BOUNDS.intensity[0]}
            max={COLOR_PARAM_BOUNDS.intensity[1]}
            step={1}
            disabled={locked || color.preset === 'none'}
            {...numInputProps(
              'color-intensity',
              Math.round(color.intensity),
              COLOR_PARAM_BOUNDS.intensity[0],
              COLOR_PARAM_BOUNDS.intensity[1],
              n => setColorPatch({ intensity: n }, { preview: false }),
            )}
          />
          <span className="clip-kf-unit">%</span>
          <button
            type="button"
            aria-label="Reset Intensity"
            disabled={locked || color.intensity === DEFAULT_COLOR_GRADE.intensity}
            onClick={() => setColorPatch({ intensity: DEFAULT_COLOR_GRADE.intensity })}
          >
            Reset
          </button>
        </div>
      </div>

      <div className="color-manual-groups">
        {MANUAL_CONTROL_GROUPS.map(group => (
          <div key={group.title} className="color-manual-group">
            <h3 className="color-group-title">{group.title}</h3>
            {group.items.map(({ key, label, unit, step }) => {
              const [min, max] = COLOR_PARAM_BOUNDS[key];
              const rawVal = color[key];
              const displayVal = step < 1 ? Number(rawVal.toFixed(2)) : Math.round(rawVal);
              const isDefault = Math.abs(rawVal - DEFAULT_COLOR_GRADE[key]) < 1e-6;
              return (
                <div key={key} className="clip-kf-row color-slider-row">
                  <label htmlFor={`color-${key}`}>{label}</label>
                  <input
                    id={`color-${key}`}
                    type="range"
                    min={min}
                    max={max}
                    step={step}
                    value={rawVal}
                    onChange={e => setColorPatch({ [key]: Number(e.target.value) }, { preview: true })}
                    onPointerCancel={cancelAdjustment}
                    onPointerUp={commitCurrentEdl}
                    onKeyUp={commitCurrentEdl}
                    onBlur={commitCurrentEdl}
                  />
                  <input
                    aria-label={`${label} value`}
                    type="number"
                    min={min}
                    max={max}
                    step={step}
                    {...numInputProps(`color-${key}`, displayVal, min, max, n => setColorPatch({ [key]: n }, { preview: false }))}
                  />
                  <span className="clip-kf-unit">{unit}</span>
                  <button
                    type="button"
                    aria-label={`Reset ${label}`}
                    disabled={locked || isDefault}
                    onClick={() => setColorPatch({ [key]: DEFAULT_COLOR_GRADE[key] })}
                  >
                    Reset
                  </button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </fieldset>
  );
}
