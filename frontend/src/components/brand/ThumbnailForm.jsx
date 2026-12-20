import { useRef, useState } from 'react';
import { toast } from 'sonner';
import { Icon } from '../ui/Identity.jsx';
import { Reveal } from '../ui/Controls.jsx';
import { Input } from '../ui/Input.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { AnimatedCombobox } from '../ui/Combobox.jsx';
import { Button } from '../ui/Surfaces.jsx';
import ThumbnailPreview from './ThumbnailPreview.jsx';
import {
  BRAND_FONTS,
  FONT_MAP,
  THUMBNAIL_ASPECT_RATIOS,
  ASPECT_RATIO_MAP,
  THUMBNAIL_STYLES,
  THUMBNAIL_LEGACY_STYLES,
  getThumbnailStyleById,
  createThumbnailState,
} from '../../config/brandTemplates.js';
import '../../styles/brand-studio.css';

function fmtTime(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '0:00';
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export default function ThumbnailForm({ studio }) {
  const { videos, videoId, setVideoId, kit, logo, proxy, busy, act, thumbnail, thumbnailMeta } = studio;
  const videoRef = useRef(null);
  const [seconds, setSeconds] = useState('0');
  const [duration, setDuration] = useState(0);
  const [frameSrc, setFrameSrc] = useState('/desert-run.webp');
  const [generating, setGenerating] = useState(false);
  const [showClassic, setShowClassic] = useState(false);
  const [state, setState] = useState(() => ({
    ...createThumbnailState('cinematic', '9:16'),
    title: '',
  }));

  function captureFrame() {
    const vid = videoRef.current;
    if (!vid || !vid.videoWidth || !vid.videoHeight) return;
    try {
      const canvas = document.createElement('canvas');
      const maxW = 540;
      const scale = Math.min(1, maxW / vid.videoWidth);
      canvas.width = Math.max(2, Math.round(vid.videoWidth * scale));
      canvas.height = Math.max(2, Math.round(vid.videoHeight * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
      setFrameSrc(canvas.toDataURL('image/jpeg', 0.85));
    } catch {
      // Keep fallback frame if canvas extraction is blocked before decode.
    }
  }

  function updateField(key, value) {
    setState(prev => ({ ...prev, [key]: value }));
  }

  function handleSelectStyle(styleId) {
    const next = createThumbnailState(styleId, state.aspectRatio);
    setState(prev => ({
      ...next,
      title: prev.title,
      cropX: prev.cropX,
      cropY: prev.cropY,
      useWatermark: prev.useWatermark,
    }));
  }

  function handleFontChange(fontId) {
    const weights = FONT_MAP[fontId]?.weights ?? [700];
    setState(prev => ({
      ...prev,
      headlineFont: fontId,
      headlineWeight: weights.includes(prev.headlineWeight) ? prev.headlineWeight : weights[weights.length - 1],
    }));
  }

  function handleResetDefaults() {
    const next = createThumbnailState(state.template, state.aspectRatio);
    setState(prev => ({
      ...next,
      title: prev.title,
    }));
  }

  async function handleGenerate(event) {
    event.preventDefault();
    const numericSeconds = Number(seconds);
    if (!Number.isFinite(numericSeconds) || numericSeconds < 0) return;
    if (!state.title.trim()) return;
    setGenerating(true);
    try {
      await act('thumbnail', {
        seconds: numericSeconds,
        template: state.template,
        aspectRatio: state.aspectRatio,
        title: state.title.trim(),
        subtitle: state.subtitle.trim() ? state.subtitle.trim() : undefined,
        headlineFont: state.headlineFont,
        headlineSize: Number(state.headlineSize),
        headlineWeight: Number(state.headlineWeight),
        textColor: state.textColor,
        accentColor: state.accentColor,
        textAlign: state.textAlign,
        textPosition: state.textPosition,
        outline: Boolean(state.outline),
        shadow: Boolean(state.shadow),
        overlayOpacity: Number(state.overlayOpacity),
        cropX: Number(state.cropX),
        cropY: Number(state.cropY),
        useWatermark: Boolean(state.useWatermark && logo?.src && kit?.id),
      });
      toast.success('Thumbnail generated');
    } finally {
      setGenerating(false);
    }
  }

  const isBusy = Boolean(busy || generating);
  const hasVideo = Boolean(videoId);
  const dims = ASPECT_RATIO_MAP[state.aspectRatio] ?? ASPECT_RATIO_MAP['9:16'];
  const fontWeights = FONT_MAP[state.headlineFont]?.weights ?? [400, 700];
  const activeStyle = getThumbnailStyleById(state.template);
  const watermarkSpec = kit?.watermark && logo?.src
    ? { ...kit.watermark, logoSrc: logo.src }
    : null;
  const parsedSec = Number(seconds);
  const validTime = seconds !== '' && Number.isFinite(parsedSec) && parsedSec >= 0;

  return (
    <div className="brand-panel thumbnail-panel">
      <header>
        <Icon name="image-add" size={17} />
        <h2>Thumbnail generator</h2>
        <span className="kit-badge">{dims.width} × {dims.height} · {state.aspectRatio}</span>
        {isBusy && <span className="brand-spinner" aria-label="Generating…" />}
      </header>

      <div className="panel-body">
        {/* Video selector */}
        <div className="brand-field">
          <span>Source video</span>
          <AnimatedCombobox
            value={videoId}
            disabled={isBusy}
            aria-label="Source video"
            placeholder="— Select a video —"
            searchPlaceholder="Search videos…"
            onValueChange={val => {
              setVideoId(val);
              setSeconds('0');
              setDuration(0);
              setFrameSrc('/desert-run.webp');
            }}
            options={[
              { value: '', label: '— Select a video —' },
              ...videos.map(item => ({ value: item._id, label: item.title })),
            ]}
          />
        </div>

        {proxy.error && (
          <p className="brand-error" role="alert"><Icon name="close" size={15} />{proxy.error} Enter frame time manually.</p>
        )}

        {/* Video player + frame picker */}
        {proxy.src && (
          <Reveal>
            <div className="thumb-video-wrap">
              <video
                key={videoId}
                ref={videoRef}
                src={proxy.src}
                controls
                preload="metadata"
                onLoadedMetadata={e => setDuration(e.currentTarget.duration)}
                onLoadedData={captureFrame}
                onSeeked={captureFrame}
              />
              {duration > 0 && (
                <div className="thumb-seek-bar">
                  <input
                    type="range"
                    min={0}
                    max={duration}
                    step={0.1}
                    value={seconds || 0}
                    onChange={e => {
                      setSeconds(e.target.value);
                      if (videoRef.current) videoRef.current.currentTime = Number(e.target.value);
                    }}
                    aria-label="Seek to frame"
                  />
                  <span>{fmtTime(Number(seconds))} / {fmtTime(duration)}</span>
                </div>
              )}
            </div>
            <Button
              type="button"
              variant="secondary"
              className="thumb-use-frame"
              disabled={isBusy}
              onClick={() => {
                if (videoRef.current) {
                  setSeconds(String(Number(videoRef.current.currentTime.toFixed(2))));
                  captureFrame();
                }
              }}
            >
              <Icon name="check" size={15} /> Use current frame
            </Button>
          </Reveal>
        )}

        {/* Style cards grid */}
        <div className="brand-field">
          <div className="thumb-section-head">
            <span>Style presets ({THUMBNAIL_STYLES.length})</span>
            <button
              type="button"
              className="thumb-link-btn"
              onClick={() => setShowClassic(v => !v)}
            >
              {showClassic ? 'Hide classic styles' : 'Classic styles'}
            </button>
          </div>
          <div className="thumb-styles-grid">
            {THUMBNAIL_STYLES.map(style => {
              const selected = state.template === style.id;
              return (
                <button
                  key={style.id}
                  type="button"
                  className="thumb-style-card"
                  data-selected={selected}
                  aria-pressed={selected}
                  onClick={() => handleSelectStyle(style.id)}
                >
                  <div className="thumb-style-card-media">
                    <ThumbnailPreview
                      compact
                      state={{ ...createThumbnailState(style, state.aspectRatio), title: state.title || style.name }}
                      frameSrc={frameSrc}
                    />
                  </div>
                  <div className="thumb-style-card-meta">
                    <strong>{style.name}</strong>
                    <small>{style.description}</small>
                  </div>
                </button>
              );
            })}
          </div>
          {showClassic && (
            <div className="thumb-classic-row">
              {THUMBNAIL_LEGACY_STYLES.map(legacy => (
                <button
                  key={legacy.id}
                  type="button"
                  className="tpl-cat-btn"
                  aria-pressed={state.template === legacy.id}
                  onClick={() => handleSelectStyle(legacy.id)}
                >
                  {legacy.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Editor form + Live preview */}
        <form onSubmit={handleGenerate} className="thumb-editor-grid">
          <fieldset disabled={!hasVideo || isBusy} className="thumb-controls-col" style={{ border: 'none', padding: 0 }}>
            <div className="thumb-row-2">
              <div className="brand-field">
                <span>Aspect ratio</span>
                <AnimatedSelect
                  value={state.aspectRatio}
                  onValueChange={v => updateField('aspectRatio', v)}
                  aria-label="Aspect ratio"
                  options={THUMBNAIL_ASPECT_RATIOS.map(r => ({ value: r.id, label: `${r.label} (${r.width}×${r.height})` }))}
                />
              </div>

              <div className="brand-field">
                <span>Frame time (seconds)</span>
                <Input
                  type="number"
                  required
                  min={0}
                  step="any"
                  value={seconds}
                  onChange={e => setSeconds(e.target.value)}
                  placeholder="0.0"
                />
              </div>
            </div>

            <div className="brand-field">
              <span>Headline</span>
              <textarea
                name="title"
                rows={2}
                required
                maxLength={160}
                value={state.title}
                onChange={e => updateField('title', e.target.value)}
                placeholder="One or two punchy lines…"
              />
            </div>

            <div className="brand-field">
              <span>Subtitle (optional)</span>
              <Input
                type="text"
                maxLength={120}
                value={state.subtitle}
                onChange={e => updateField('subtitle', e.target.value)}
                placeholder={activeStyle.defaults.subtitle || 'Episode / Replay tag'}
              />
            </div>

            <div className="thumb-row-3">
              <div className="brand-field">
                <span>Font</span>
                <AnimatedSelect
                  value={state.headlineFont}
                  onValueChange={handleFontChange}
                  aria-label="Headline font"
                  options={BRAND_FONTS.map(f => ({ value: f.id, label: f.label }))}
                />
              </div>

              <div className="brand-field">
                <span>Weight</span>
                <AnimatedSelect
                  value={String(state.headlineWeight)}
                  onValueChange={v => updateField('headlineWeight', Number(v))}
                  aria-label="Headline weight"
                  options={fontWeights.map(w => ({ value: String(w), label: String(w) }))}
                />
              </div>

              <div className="brand-field">
                <span>Alignment</span>
                <AnimatedSelect
                  value={state.textAlign}
                  onValueChange={v => updateField('textAlign', v)}
                  aria-label="Text alignment"
                  options={[
                    { value: 'left', label: 'Left' },
                    { value: 'center', label: 'Center' },
                    { value: 'right', label: 'Right' },
                  ]}
                />
              </div>
            </div>

            <div className="thumb-row-3">
              <div className="brand-field">
                <span>Position</span>
                <AnimatedSelect
                  value={state.textPosition}
                  onValueChange={v => updateField('textPosition', v)}
                  aria-label="Text position"
                  options={[
                    { value: 'top', label: 'Top' },
                    { value: 'center', label: 'Center' },
                    { value: 'bottom', label: 'Bottom' },
                  ]}
                />
              </div>

              <label className="brand-field">
                <span>Text color</span>
                <input
                  type="color"
                  className="color-swatch"
                  value={state.textColor}
                  onChange={e => updateField('textColor', e.target.value)}
                />
              </label>

              <label className="brand-field">
                <span>Accent color</span>
                <input
                  type="color"
                  className="color-swatch"
                  value={state.accentColor}
                  onChange={e => updateField('accentColor', e.target.value)}
                />
              </label>
            </div>

            <div className="thumb-row-2">
              <label className="range-row">
                <span><span>Headline size</span><strong>{state.headlineSize}px</strong></span>
                <input
                  type="range"
                  min={28}
                  max={110}
                  step={2}
                  value={state.headlineSize}
                  onChange={e => updateField('headlineSize', Number(e.target.value))}
                />
              </label>

              <label className="range-row">
                <span><span>Overlay scrim</span><strong>{state.overlayOpacity}%</strong></span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={2}
                  value={state.overlayOpacity}
                  onChange={e => updateField('overlayOpacity', Number(e.target.value))}
                />
              </label>
            </div>

            <div className="thumb-row-2">
              <label className="range-row">
                <span><span>Crop X (horizontal)</span><strong>{state.cropX}%</strong></span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={state.cropX}
                  onChange={e => updateField('cropX', Number(e.target.value))}
                />
              </label>

              <label className="range-row">
                <span><span>Crop Y (vertical)</span><strong>{state.cropY}%</strong></span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={state.cropY}
                  onChange={e => updateField('cropY', Number(e.target.value))}
                />
              </label>
            </div>

            <div className="thumb-toggles">
              <label className="tpl-vis-toggle">
                <input
                  type="checkbox"
                  checked={state.outline}
                  onChange={e => updateField('outline', e.target.checked)}
                />
                Outline
              </label>

              <label className="tpl-vis-toggle">
                <input
                  type="checkbox"
                  checked={state.shadow}
                  onChange={e => updateField('shadow', e.target.checked)}
                />
                Drop shadow
              </label>

              <label className="tpl-vis-toggle" title={!logo?.src ? 'Upload a PNG logo in the selected Brand Kit first' : ''}>
                <input
                  type="checkbox"
                  disabled={!logo?.src}
                  checked={Boolean(state.useWatermark && logo?.src)}
                  onChange={e => updateField('useWatermark', e.target.checked)}
                />
                Include Brand Kit watermark
              </label>
            </div>

            <div className="brand-actions">
              <Button type="submit" variant="primary" disabled={!hasVideo || isBusy || !validTime || !state.title.trim()}>
                {generating
                  ? <><span className="brand-spinner" /> Generating…</>
                  : <><Icon name="image-add" size={16} /> Generate thumbnail</>}
              </Button>
              <Button type="button" variant="secondary" disabled={isBusy} onClick={handleResetDefaults}>
                Reset defaults
              </Button>
            </div>
          </fieldset>

          {/* Live thumbnail preview */}
          <div className="thumb-live-col">
            <div className="thumb-live-card">
              <div className="thumb-live-head">
                <strong>Live thumbnail preview</strong>
                <span className="kit-badge">{dims.width} × {dims.height}</span>
              </div>
              <div className="thumb-live-stage">
                <ThumbnailPreview state={state} frameSrc={frameSrc} watermark={watermarkSpec} />
              </div>
              <span className="brand-info">
                Style: {activeStyle.name} · Frame at {fmtTime(Number(seconds) || 0)}
              </span>
            </div>
          </div>
        </form>

        {/* Rendered PNG output */}
        {thumbnail && (
          <Reveal>
            <div className="thumb-output">
              {thumbnailMeta && (
                <span className="kit-badge">
                  Rendered PNG · {thumbnailMeta.width} × {thumbnailMeta.height} · {thumbnailMeta.aspectRatio}
                </span>
              )}
              <img src={thumbnail} alt="Generated thumbnail" />
              <a
                href={thumbnail}
                download={`clipforge-thumbnail-${(thumbnailMeta?.aspectRatio || state.aspectRatio).replace(':', 'x')}.png`}
                className="thumb-dl"
              >
                <Icon name="download" size={16} /> Download PNG
              </a>
            </div>
          </Reveal>
        )}
      </div>
    </div>
  );
}
