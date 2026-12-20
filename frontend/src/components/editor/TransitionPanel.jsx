import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_TRANSITION_DURATION,
  MIN_TRANSITION_DURATION,
  TRANSITION_CATEGORIES,
  TRANSITION_EASINGS,
  TRANSITION_PARAM_BOUNDS,
  TRANSITION_PRESETS,
  TRANSITION_PRESET_MAP,
  createDefaultTransition,
  isBoundaryCutTransition,
  maxSafeBoundaryDuration,
  normalizeTransition,
  quantizeTransitionDuration,
  transitionIsActive,
} from '../../../../shared/edl/transitions.mjs';
import { Button } from '../ui/Surfaces.jsx';
import { applyTransitionToAllCuts } from './timeline.js';
import { drawTransitionThumb2d } from './transitionPreview.js';

const CONTROL_LABELS = {
  intensity: { label: 'Strength', unit: '%', step: 1 },
  zoom: { label: 'Zoom amount', unit: 'x', step: 0.05 },
  blur: { label: 'Blur amount', unit: '%', step: 1 },
  shake: { label: 'Shake amplitude', unit: 'px', step: 1 },
  frequency: { label: 'Shake frequency', unit: 'Hz', step: 1 },
  rgbSplit: { label: 'RGB separation', unit: 'px', step: 1 },
  feather: { label: 'Mask feather', unit: '%', step: 1 },
};

function TransitionThumbCanvas({ preset, selected }) {
  const ref = useRef(null);
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return undefined;
    drawTransitionThumb2d(canvas, preset, 0.5);
    if (!hovered && !selected) return undefined;

    let rafId = 0;
    const t0 = performance.now();
    const tick = (now) => {
      const p = ((now - t0) % 1400) / 1400;
      drawTransitionThumb2d(canvas, preset, p);
      rafId = requestAnimationFrame(tick);
    };
    if (hovered) rafId = requestAnimationFrame(tick);
    return () => { if (rafId) cancelAnimationFrame(rafId); };
  }, [preset, hovered, selected]);

  return (
    <canvas
      ref={ref}
      width={64}
      height={38}
      className="tx-preset-thumb"
      aria-hidden="true"
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    />
  );
}

export default function TransitionPanel({
  clip,
  clipTrack,
  edl,
  ui,
  store,
  locked,
  applyAction,
  commitCurrentEdl,
  cancelAdjustment,
  numInputProps,
}) {
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');

  const sortedVideo = useMemo(
    () => (clipTrack?.type === 'video' ? [...clipTrack.items].sort((a, b) => a.start - b.start) : []),
    [clipTrack],
  );
  const clipIndex = sortedVideo.findIndex((c) => c.id === clip.id);
  const prevClip = clipIndex > 0 ? sortedVideo[clipIndex - 1] : null;
  const nextClip = clipIndex >= 0 && clipIndex + 1 < sortedVideo.length ? sortedVideo[clipIndex + 1] : null;
  const currentOverlap = isBoundaryCutTransition(clip.transition) ? clip.transition.duration : 0;
  const adjacentTouch = Boolean(
    prevClip && (currentOverlap > 0 || Math.abs((prevClip.start + prevClip.duration) - clip.start) <= 1e-4),
  );
  const maxCutCap = adjacentTouch ? maxSafeBoundaryDuration(sortedVideo, clipIndex, edl.fps) : 0;
  const maxSoloFadeIn = Math.max(0, clip.duration - (nextClip && isBoundaryCutTransition(nextClip.transition) ? nextClip.transition.duration : 0) - 1 / (edl.fps || 30));

  const tx = normalizeTransition(clip.transition);
  const activeType = tx.type;
  const presetDef = TRANSITION_PRESET_MAP.get(activeType) ?? null;

  const filteredPresets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return TRANSITION_PRESETS.filter((p) => {
      if (!adjacentTouch && p.id !== 'fade') return false;
      if (category !== 'All' && p.category !== category) return false;
      if (!q) return true;
      return (
        p.label.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.keywords.includes(q)
      );
    });
  }, [adjacentTouch, category, search]);

  const exitTx = normalizeTransition(clip.exitTransition);
  const hasOutCutOverlap = Boolean(nextClip && isBoundaryCutTransition(nextClip.transition));
  const maxExitFade = Math.max(0, clip.duration - (transitionIsActive(clip.transition) ? clip.transition.duration : 0) - 1 / (edl.fps || 30));

  function selectPreset(presetId) {
    if (locked) return;
    if (presetId === 'none') {
      applyAction({ type: 'transition', transition: { type: 'none', duration: 0 } });
      return;
    }
    const existingDur = tx.duration > 0 ? tx.duration : DEFAULT_TRANSITION_DURATION;
    const cap = adjacentTouch ? maxCutCap : maxSoloFadeIn;
    const targetDur = quantizeTransitionDuration(Math.min(existingDur, Math.max(MIN_TRANSITION_DURATION, cap)), edl.fps);
    const next = createDefaultTransition(presetId, targetDur);
    if (!adjacentTouch && presetId === 'fade') next.mode = 'in';
    applyAction({ type: 'transition', transition: next });
    ui.selectTransitionBoundary(clip.id, clip.id);
  }

  function updateTransitionField(patch, { preview = false } = {}) {
    if (!presetDef || locked) return;
    const next = { ...tx, ...patch };
    applyAction({ type: 'transition', transition: next }, { preview });
  }

  function handleApplyToAll() {
    if (!presetDef || locked) return;
    const res = applyTransitionToAllCuts(edl, tx);
    if (res.edl) ui.change(res.edl);
  }

  const durMax = Math.max(MIN_TRANSITION_DURATION, adjacentTouch ? maxCutCap : maxSoloFadeIn);
  const durStep = Number((1 / (edl.fps || 30)).toFixed(3));
  const isBoundaryHighlight = ui.selectedTransitionBoundaryId === clip.id;

  return (
    <fieldset
      disabled={locked}
      className={`clip-inspector-panel tx-panel ${isBoundaryHighlight ? 'tx-panel-focused' : ''}`}
      aria-label="Video transitions"
    >
      <legend>Transitions ({TRANSITION_PRESETS.length} presets)</legend>
      <div className="clip-inspector-row tx-meta-bar">
        <span>
          {adjacentTouch
            ? `Cut boundary: ${prevClip.id} → ${clip.id} (overlap ${(currentOverlap).toFixed(2)}s)`
            : `Clip edge: ${clip.id} (Move or place adjacent to another clip for cut transitions, or use Fade In/Out)`}
        </span>
      </div>

      <div className="tx-toolbar">
        <input
          type="search"
          aria-label="Search transitions"
          placeholder="Search transitions…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button
          type="button"
          variant="secondary"
          disabled={!presetDef}
          onClick={() => store.getState().setTransitionClipboard({ ...tx })}
        >
          Copy transition
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!ui.transitionClipboard || !adjacentTouch}
          onClick={() => {
            const copied = store.getState().transitionClipboard;
            if (copied) applyAction({ type: 'transition', transition: copied });
          }}
        >
          Paste transition
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!presetDef || !adjacentTouch}
          onClick={handleApplyToAll}
        >
          Apply to all cuts
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!presetDef}
          onClick={() => applyAction({ type: 'transition', transition: createDefaultTransition(presetDef.id) })}
        >
          Reset defaults
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={!transitionIsActive(tx)}
          onClick={() => applyAction({ type: 'transition', transition: { type: 'none', duration: 0 } })}
        >
          Remove transition
        </Button>
      </div>

      <div className="clip-inspector-tabs tx-categories" role="tablist" aria-label="Transition categories">
        {['All', ...TRANSITION_CATEGORIES].map((cat) => (
          <button
            key={cat}
            type="button"
            role="tab"
            aria-selected={category === cat}
            className={category === cat ? 'tx-cat-active' : undefined}
            onClick={() => setCategory(cat)}
          >
            {cat}
          </button>
        ))}
      </div>

      <div className="tx-preset-grid" role="group" aria-label="Transition presets">
        {filteredPresets.map((preset) => {
          const selected = activeType === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              className="tx-preset-card"
              data-transition-id={preset.id}
              aria-pressed={selected}
              onClick={() => selectPreset(preset.id)}
            >
              <TransitionThumbCanvas preset={preset} selected={selected} />
              <span className="tx-preset-name">{preset.label}</span>
              <span className="tx-preset-cat">{preset.category}</span>
            </button>
          );
        })}
        {filteredPresets.length === 0 && (
          <p className="clip-inspector-empty">No matching transitions found.</p>
        )}
      </div>

      {presetDef && (
        <div className="tx-controls">
          <div className="clip-kf-row color-slider-row">
            <label htmlFor="tx-duration">Duration</label>
            <input
              id="tx-duration"
              type="range"
              min={MIN_TRANSITION_DURATION}
              max={durMax}
              step={durStep}
              value={Math.min(durMax, tx.duration)}
              onChange={(e) => updateTransitionField({ duration: Number(e.target.value) }, { preview: true })}
              onPointerCancel={cancelAdjustment}
              onPointerUp={commitCurrentEdl}
              onKeyUp={commitCurrentEdl}
              onBlur={commitCurrentEdl}
            />
            <input
              aria-label="Transition duration value"
              type="number"
              min={MIN_TRANSITION_DURATION}
              max={durMax}
              step={0.05}
              {...numInputProps(
                'tx-duration',
                Number(tx.duration.toFixed(2)),
                MIN_TRANSITION_DURATION,
                durMax,
                (n) => updateTransitionField({ duration: n }, { preview: false }),
              )}
            />
            <span className="clip-kf-unit">s</span>
          </div>

          <div className="clip-inspector-row">
            {presetDef.controls.includes('easing') && (
              <label>Easing{' '}
                <select
                  aria-label="Transition easing"
                  value={tx.easing ?? 'easeInOut'}
                  onChange={(e) => updateTransitionField({ easing: e.target.value })}
                >
                  {TRANSITION_EASINGS.map((ease) => <option key={ease} value={ease}>{ease}</option>)}
                </select>
              </label>
            )}
            {presetDef.controls.includes('direction') && presetDef.allowedDirections && (
              <label>Direction{' '}
                <select
                  aria-label="Transition direction"
                  value={tx.direction ?? presetDef.allowedDirections[0]}
                  onChange={(e) => updateTransitionField({ direction: e.target.value })}
                >
                  {presetDef.allowedDirections.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              </label>
            )}
            {presetDef.controls.includes('mode') && presetDef.allowedModes && (
              <label>Mode{' '}
                <select
                  aria-label="Transition mode"
                  value={tx.mode ?? presetDef.allowedModes[0]}
                  onChange={(e) => updateTransitionField({ mode: e.target.value })}
                >
                  {(adjacentTouch ? presetDef.allowedModes : presetDef.allowedModes.filter((m) => m === 'in' || m === 'out'))
                    .map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              </label>
            )}
            {presetDef.controls.includes('flashColor') && (
              <label>Flash / Fade color{' '}
                <input
                  aria-label="Transition color"
                  type="color"
                  value={tx.flashColor ?? presetDef.defaults.flashColor ?? '#ffffff'}
                  onChange={(e) => updateTransitionField({ flashColor: e.target.value })}
                />
              </label>
            )}
          </div>

          {presetDef.controls.filter((c) => Object.hasOwn(CONTROL_LABELS, c)).map((key) => {
            const meta = CONTROL_LABELS[key];
            const [min, max] = TRANSITION_PARAM_BOUNDS[key];
            const val = tx[key] ?? presetDef.defaults[key] ?? min;
            const displayVal = meta.step < 1 ? Number(val.toFixed(2)) : Math.round(val);
            return (
              <div key={key} className="clip-kf-row color-slider-row">
                <label htmlFor={`tx-${key}`}>{meta.label}</label>
                <input
                  id={`tx-${key}`}
                  type="range"
                  min={min}
                  max={max}
                  step={meta.step}
                  value={val}
                  onChange={(e) => updateTransitionField({ [key]: Number(e.target.value) }, { preview: true })}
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
                  {...numInputProps(
                    `tx-${key}`,
                    displayVal,
                    min,
                    max,
                    (n) => updateTransitionField({ [key]: n }, { preview: false }),
                  )}
                />
                <span className="clip-kf-unit">{meta.unit}</span>
              </div>
            );
          })}
        </div>
      )}

      {!hasOutCutOverlap && maxExitFade >= MIN_TRANSITION_DURATION && (
        <div className="tx-exit-row clip-inspector-row">
          <span>Clip Fade Out:</span>
          {exitTx.type === 'fade' ? (
            <>
              <input
                aria-label="Fade Out transition seconds"
                type="number"
                min={MIN_TRANSITION_DURATION}
                max={maxExitFade}
                step={0.05}
                value={Number(exitTx.duration.toFixed(2))}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= MIN_TRANSITION_DURATION && n <= maxExitFade) {
                    applyAction({ type: 'transition', exitTransition: { ...exitTx, duration: n } });
                  }
                }}
              />
              <button
                type="button"
                onClick={() => applyAction({ type: 'transition', exitTransition: { type: 'none', duration: 0 } })}
              >
                Remove Fade Out
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => applyAction({
                type: 'transition',
                exitTransition: {
                  type: 'fade',
                  mode: 'out',
                  duration: Math.min(0.6, maxExitFade),
                  easing: 'easeInOut',
                  flashColor: '#000000',
                },
              })}
            >
              Add Fade Out
            </button>
          )}
        </div>
      )}
    </fieldset>
  );
}
