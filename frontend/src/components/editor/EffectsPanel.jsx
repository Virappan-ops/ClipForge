import { useEffect, useMemo, useRef, useState } from 'react';
import {
  EFFECT_CATEGORIES,
  EFFECT_PRESETS,
} from '../../../../shared/edl/effects.mjs';
import { addEffectItem } from './timeline.js';
import { drawEffectPresetThumbnail } from './effectPreview.js';
import { Button } from '../ui/Surfaces.jsx';

function EffectPresetCard({ preset, locked, onAdd }) {
  const thumbRef = useRef(null);
  const [hovering, setHovering] = useState(false);

  useEffect(() => {
    const el = thumbRef.current;
    if (!el) return undefined;
    drawEffectPresetThumbnail(el, preset, 0.45);
    if (!hovering) return undefined;
    let raf = 0;
    const start = performance.now();
    const tick = (now) => {
      const p = ((now - start) % 1400) / 1400;
      drawEffectPresetThumbnail(el, preset, p);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [hovering, preset]);

  return (
    <div
      className="tx-preset-card"
      draggable={!locked}
      onMouseEnter={() => setHovering(true)}
      onMouseLeave={() => setHovering(false)}
      onDragStart={(e) => {
        if (locked) { e.preventDefault(); return; }
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('application/x-clipforge-effect', preset.id);
      }}
      style={{ display: 'grid', gap: '0.25rem', justifyItems: 'center' }}
    >
      <canvas ref={thumbRef} width={72} height={42} className="tx-preset-thumb" aria-hidden="true" />
      <span className="tx-preset-name">
        {preset.label}
        {preset.flagship ? ' ★' : ''}
      </span>
      <span className="tx-preset-cat">
        {preset.category}
        {preset.isFlash ? ' · Flash' : ''}
      </span>
      <Button
        type="button"
        variant="secondary"
        disabled={locked}
        aria-label={`Add ${preset.label} effect`}
        onClick={() => onAdd(preset.id)}
      >
        + Add
      </Button>
    </div>
  );
}

export default function EffectsPanel({
  edl,
  playhead = 0,
  onChange,
  locked,
  onSelect,
}) {
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const [error, setError] = useState('');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return EFFECT_PRESETS.filter((preset) => {
      if (category !== 'All' && preset.category !== category) return false;
      if (!q) return true;
      return preset.label.toLowerCase().includes(q) ||
        preset.category.toLowerCase().includes(q) ||
        preset.keywords.toLowerCase().includes(q);
    });
  }, [category, search]);

  function handleAddEffect(presetId) {
    if (locked) return;
    const res = addEffectItem(edl, presetId, { start: playhead });
    if (res.error) {
      setError(res.error);
      return;
    }
    setError('');
    onChange(res.edl);
    onSelect?.(res.item.id);
  }

  return (
    <section className="editor-effects-panel" aria-label="Video effects catalogue">
      <div className="tx-toolbar" style={{ marginBottom: '0.5rem' }}>
        <h3 style={{ margin: 0 }}>Video Effects ({EFFECT_PRESETS.length})</h3>
        <input
          type="search"
          placeholder="Search 45 effects…"
          aria-label="Search video effects"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </div>

      <p role="note" style={{ fontSize: '0.78rem', margin: '0 0 0.5rem', opacity: 0.85 }}>
        Flash effects use restrained default pulse rates; avoid stacking rapid high-contrast flashes for photosensitive viewers. Drag or click + Add to place on an effect track.
      </p>

      <div role="tablist" aria-label="Effect categories" className="tx-categories" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem', marginBottom: '0.55rem' }}>
        {['All', ...EFFECT_CATEGORIES].map(cat => (
          <button
            key={cat}
            type="button"
            role="tab"
            aria-selected={category === cat}
            onClick={() => setCategory(cat)}
          >
            {cat}
          </button>
        ))}
      </div>

      {error && <p role="alert">{error}</p>}

      {filtered.length === 0 ? (
        <p>No matching effects found.</p>
      ) : (
        <div className="tx-preset-grid" aria-label="Effect presets">
          {filtered.map(preset => (
            <EffectPresetCard
              key={preset.id}
              preset={preset}
              locked={locked}
              onAdd={handleAddEffect}
            />
          ))}
        </div>
      )}
    </section>
  );
}
