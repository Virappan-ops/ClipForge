import { useState } from 'react';
import { toast } from 'sonner';
import { Confirm, Reveal } from '../ui/Controls.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Input } from '../ui/Input.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { AnimatedCombobox } from '../ui/Combobox.jsx';
import { Button } from '../ui/Surfaces.jsx';
import '../../styles/brand-studio.css';

const POSITIONS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];
const POSITION_LABELS = {
  'top-left': 'Top left', 'top-right': 'Top right',
  'bottom-left': 'Bottom left', 'bottom-right': 'Bottom right',
};

// ── Color swatch + hidden input ──────────────────────────────────────────────
function ColorField({ name, label, defaultValue }) {
  const [val, setVal] = useState(defaultValue || '#aed8c5');
  return (
    <div className="color-swatch-wrap">
      <input
        type="color" name={name} value={val}
        onChange={e => setVal(e.target.value)}
        className="color-swatch" aria-label={label} title={label}
      />
      <span className="color-label">{label}<br /><small>{val}</small></span>
    </div>
  );
}

// ── Range slider with live value ─────────────────────────────────────────────
function RangeField({ name, label, min, max, step, defaultValue, unit }) {
  const [val, setVal] = useState(defaultValue);
  return (
    <div className="brand-field range-row">
      <span>
        <span>{label}</span>
        <span>{val}{unit}</span>
      </span>
      <input type="range" name={name} min={min} max={max} step={step}
        value={val} onChange={e => setVal(Number(e.target.value))} />
    </div>
  );
}

// ── Logo upload zone ─────────────────────────────────────────────────────────
function LogoZone({ kit, logo, busy, onUpload }) {
  const [drag, setDrag] = useState(false);

  function handleFiles(files) {
    const file = files?.[0];
    if (!file) return;
    if (file.type !== 'image/png') { toast.error('Please select a PNG image'); return; }
    onUpload(file);
  }

  if (logo.src) {
    return (
      <div className="logo-zone">
        <div className="logo-preview">
          <img src={logo.src} alt="Brand logo preview" />
          <label className="logo-replace cf-icon" title="Replace logo" aria-label="Replace logo"
            onDragOver={e => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={e => { e.preventDefault(); setDrag(false); handleFiles(e.dataTransfer.files); }}>
            <Icon name="image-upload" size={16} />
            <input type="file" accept="image/png" disabled={busy} className="sr-only"
              onChange={e => handleFiles(e.target.files)} />
          </label>
        </div>
        {logo.error && <p className="brand-error" role="alert"><Icon name="close" size={15} />{logo.error}</p>}
      </div>
    );
  }

  return (
    <div className="logo-zone">
      <label className="logo-upload" data-drag={drag}
        onDragOver={e => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={e => { e.preventDefault(); setDrag(false); handleFiles(e.dataTransfer.files); }}>
        <Icon name="image-upload" size={22} />
        <span style={{ fontSize: '.86rem', fontWeight: 500 }}>Drop PNG logo here</span>
        <small>or click to browse · max 1 MiB</small>
        <input type="file" accept="image/png" disabled={!kit || busy}
          onChange={e => handleFiles(e.target.files)} />
      </label>
      {logo.error && <p className="brand-error" role="alert"><Icon name="close" size={15} />{logo.error}</p>}
      {!kit && <p className="brand-info">Save a brand kit first to upload a logo.</p>}
    </div>
  );
}

// ── Main brand kit form ──────────────────────────────────────────────────────
export default function BrandKitForm({ studio }) {
  const { kit, kits, kitId, setKitId, logo, busy, act } = studio;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dirty, setDirty] = useState(false);

  async function handleSave(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const isNew = !kit;
    try {
      const saved = await act('save', {
        template: studio.templateState,
        name: fields.get('name'),
        colors: [fields.get('accent'), fields.get('secondary')],
        watermark: {
          pos: fields.get('position'),
          opacity: Number(fields.get('opacity')) / 100,
          scale: Number(fields.get('scale')) / 100,
        },
      });
      if (!saved) return;
      setDirty(false);
      toast.success(isNew ? 'Brand kit created' : 'Brand kit saved');
    } catch {
      // error shown by useBrandStudio in studio.error
    }
  }

  async function handleDelete() {
    setConfirmDelete(false);
    try {
      await act('remove');
      toast.success('Brand kit deleted');
    } catch {
      // error shown by useBrandStudio in studio.error
    }
  }

  async function handleUpload(file) {
    try {
      await act('upload', file);
      toast.success('Logo uploaded');
    } catch {
      // error shown by logo.error or studio.error
    }
  }

  return (
    <>
      {/* Kit selector bar */}
      <div className="kit-selector">
        <Icon name="brand-studio" size={17} />
        <span style={{ fontSize: '.82rem', color: 'var(--muted)', flexShrink: 0 }}>Kit:</span>
        <AnimatedCombobox
          id="kit-select"
          value={kitId}
          disabled={busy}
          aria-label="Select brand kit"
          placeholder="— New kit —"
          searchPlaceholder="Search brand kits…"
          onValueChange={val => { setKitId(val); setDirty(false); }}
          className="flex-1"
          options={[
            { value: '', label: '— New kit —' },
            ...kits.map(item => ({ value: item.id, label: item.name })),
          ]}
        />
        {dirty && <span className="kit-badge unsaved">Unsaved changes</span>}
        <div className="kit-actions">
          {kit && (
            <Button type="button" variant="icon" aria-label="Delete brand kit"
              title="Delete brand kit" disabled={busy}
              onClick={() => setConfirmDelete(true)}>
              <Icon name="trash" size={16} />
            </Button>
          )}
        </div>
      </div>

      {/* Kit editor */}
      <Reveal key={kitId}>
        <form key={kitId} onSubmit={handleSave} onChange={() => setDirty(true)}>
          <fieldset disabled={busy} style={{ border: 'none', padding: 0 }}>

            {/* Identity panel */}
            <div className="brand-panel" style={{ marginBottom: '1rem' }}>
              <header>
                <Icon name="brush" size={17} />
                <h2>Identity</h2>
                {busy && <span className="brand-spinner" aria-label="Saving…" />}
              </header>
              <div className="panel-body">
                <div className="brand-field">
                  <span>Kit name</span>
                  <Input name="name" required maxLength={80}
                    defaultValue={kit?.name ?? ''}
                    placeholder="e.g. GTA 6 Main Channel"
                    autoComplete="off" />
                </div>
                <div className="brand-field">
                  <span>Brand colors</span>
                  <div className="color-row">
                    <ColorField name="accent" label="Accent" defaultValue={kit?.colors?.[0] ?? '#aed8c5'} />
                    <ColorField name="secondary" label="Secondary" defaultValue={kit?.colors?.[1] ?? '#c4e864'} />
                  </div>
                </div>
              </div>
            </div>

            {/* Watermark panel */}
            <div className="brand-panel" style={{ marginBottom: '1rem' }}>
              <header>
                <Icon name="watermark" size={17} />
                <h2>Watermark</h2>
              </header>
              <div className="panel-body">
                <div className="brand-field">
                  <span>Position on frame</span>
                  <AnimatedSelect
                    name="position"
                    defaultValue={kit?.watermark?.pos ?? 'top-right'}
                    aria-label="Position on frame"
                    options={POSITIONS.map(pos => ({ value: pos, label: POSITION_LABELS[pos] }))}
                  />
                </div>
                <div className="watermark-grid">
                  <RangeField
                    name="opacity" label="Opacity" min={0} max={100} step={1}
                    defaultValue={Math.round((kit?.watermark?.opacity ?? 0.7) * 100)}
                    unit="%" />
                  <RangeField
                    name="scale" label="Size (% of short edge)" min={5} max={25} step={1}
                    defaultValue={Math.round((kit?.watermark?.scale ?? 0.15) * 100)}
                    unit="%" />
                </div>
              </div>
            </div>

            {/* Logo panel */}
            <div className="brand-panel" style={{ marginBottom: '1rem' }}>
              <header>
                <Icon name="image-add" size={17} />
                <h2>Logo / Watermark image</h2>
              </header>
              <div className="panel-body">
                <LogoZone kit={kit} logo={logo} busy={busy} onUpload={handleUpload} />
              </div>
            </div>

            {/* Save action */}
            <div className="brand-actions">
              <Button type="submit" variant="primary" disabled={busy}>
                {busy
                  ? <><span className="brand-spinner" /> Saving…</>
                  : <><Icon name="save" size={16} />{kit ? ' Save kit' : ' Create kit'}</>}
              </Button>
              {dirty && !kit && (
                <span className="brand-info" style={{ alignSelf: 'center' }}>
                  Saving will create a new brand kit
                </span>
              )}
            </div>

          </fieldset>
        </form>
      </Reveal>

      {/* Delete confirmation */}
      <Confirm
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete brand kit?"
        description={`Delete "${kit?.name}"? Shorts using this kit will need a new selection.`}
        action="Delete kit"
        onConfirm={handleDelete}
      />
    </>
  );
}
