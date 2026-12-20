import { BRAND_FONTS, FIELD_LABELS, FONT_MAP } from '../../config/brandTemplates.js';
import { Icon } from '../ui/Identity.jsx';
import { Input } from '../ui/Input.jsx';
import { AnimatedCombobox } from '../ui/Combobox.jsx';
import { Button } from '../ui/Surfaces.jsx';
import '../../styles/brand-templates.css';

export default function TemplateControls({ template, state, onChange, onReset }) {
  const { content, typography, colors, visibility, splitRatio } = state;

  function setContent(key, value) {
    onChange({ ...state, content: { ...content, [key]: value } });
  }
  function setTypo(key, value) {
    onChange({ ...state, typography: { ...typography, [key]: value } });
  }
  function setColor(key, value) {
    onChange({ ...state, colors: { ...colors, [key]: value } });
  }
  function setVis(key, checked) {
    onChange({ ...state, visibility: { ...visibility, [key]: checked } });
  }

  const fontInfo = FONT_MAP[typography.headlineFont] ?? BRAND_FONTS[0];
  const weights = fontInfo.weights.length > 0 ? fontInfo.weights : [400, 600, 700];

  return (
    <div className="brand-panel" style={{ marginBottom: '1rem' }}>
      <header>
        <Icon name="palette" size={17} />
        <h2>Template Styling · {template.name}</h2>
        <span className="tpl-preview-only-pill">Renders to MP4</span>
        <Button type="button" variant="secondary" onClick={onReset} style={{ padding: '.28rem .65rem', fontSize: '.78rem' }}>
          <Icon name="refresh" size={13} />
          Reset defaults
        </Button>
      </header>

      <div className="panel-body">
        <p className="brand-info">
          Template copy, fonts, colors, logo, and watermark persist with your saved Brand Kit and render into MP4 exports.
        </p>

        {/* Editable text fields relevant to this template */}
        <div className="tpl-controls-grid">
          {template.supportedFields.map(fieldKey => (
            <div
              key={fieldKey}
              className="brand-field"
              style={fieldKey === 'caption' || fieldKey === 'headline' ? { gridColumn: '1 / -1' } : undefined}
            >
              <span>{FIELD_LABELS[fieldKey] ?? fieldKey}</span>
              {fieldKey === 'caption' ? (
                <textarea
                  rows={2}
                  maxLength={180}
                  value={content[fieldKey] ?? ''}
                  onChange={e => setContent(fieldKey, e.target.value)}
                  placeholder={`Enter ${FIELD_LABELS[fieldKey] ?? fieldKey}…`}
                />
              ) : (
                <Input
                  maxLength={100}
                  value={content[fieldKey] ?? ''}
                  onChange={e => setContent(fieldKey, e.target.value)}
                  placeholder={`Enter ${FIELD_LABELS[fieldKey] ?? fieldKey}…`}
                />
              )}
            </div>
          ))}
        </div>

        {/* Typography controls */}
        <div className="tpl-controls-grid">
          <div className="brand-field">
            <span>Headline font</span>
            <AnimatedCombobox
              aria-label="Headline font"
              value={typography.headlineFont}
              searchPlaceholder="Search 16 bundled fonts…"
              onValueChange={val => {
                const nextFont = FONT_MAP[val];
                const nextWeight = nextFont && !nextFont.weights.includes(typography.headlineWeight)
                  ? nextFont.weights[nextFont.weights.length - 1]
                  : typography.headlineWeight;
                onChange({
                  ...state,
                  typography: { ...typography, headlineFont: val, headlineWeight: nextWeight },
                });
              }}
              options={BRAND_FONTS.map(f => ({
                value: f.id,
                searchText: `${f.name} ${f.category}`,
                label: (
                  <span style={{ fontFamily: f.stack }}>
                    {f.name} <small style={{ color: 'var(--muted)', fontFamily: 'system-ui' }}>({f.category})</small>
                  </span>
                ),
              }))}
            />
          </div>

          <div className="brand-field">
            <span>Text alignment</span>
            <div className="tpl-align-group" role="group" aria-label="Text alignment">
              {['left', 'center', 'right'].map(align => (
                <button
                  key={align}
                  type="button"
                  aria-pressed={typography.textAlign === align}
                  onClick={() => setTypo('textAlign', align)}
                >
                  {align[0].toUpperCase() + align.slice(1)}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="watermark-grid">
          <div className="brand-field range-row">
            <span><span>Font size</span><span>{typography.headlineSize}</span></span>
            <input
              type="range"
              min={14}
              max={42}
              step={1}
              value={typography.headlineSize}
              onChange={e => setTypo('headlineSize', Number(e.target.value))}
            />
          </div>

          <div className="brand-field range-row">
            <span><span>Line height</span><span>{Number(typography.lineHeight).toFixed(2)}</span></span>
            <input
              type="range"
              min={0.88}
              max={1.5}
              step={0.02}
              value={typography.lineHeight}
              onChange={e => setTypo('lineHeight', Number(e.target.value))}
            />
          </div>

          <div className="brand-field range-row">
            <span><span>Letter spacing</span><span>{Number(typography.letterSpacing).toFixed(2)}em</span></span>
            <input
              type="range"
              min={-0.05}
              max={0.2}
              step={0.01}
              value={typography.letterSpacing}
              onChange={e => setTypo('letterSpacing', Number(e.target.value))}
            />
          </div>

          <div className="brand-field range-row">
            <span><span>Background opacity</span><span>{colors.bgOpacity}%</span></span>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={colors.bgOpacity}
              onChange={e => setColor('bgOpacity', Number(e.target.value))}
            />
          </div>
        </div>

        {template.layout.variant === 'split-dual' && (
          <div className="brand-field range-row">
            <span><span>Media / Canvas split</span><span>{splitRatio}%</span></span>
            <input
              type="range"
              min={35}
              max={72}
              step={1}
              value={splitRatio}
              onChange={e => onChange({ ...state, splitRatio: Number(e.target.value) })}
            />
          </div>
        )}

        {/* Weight + Style toggles */}
        <div className="tpl-vis-grid">
          {weights.length > 1 && weights.map(w => (
            <button
              key={w}
              type="button"
              className="tpl-cat-btn"
              aria-pressed={typography.headlineWeight === w}
              onClick={() => setTypo('headlineWeight', w)}
            >
              Weight {w}
            </button>
          ))}
          <label className="tpl-vis-toggle">
            <input
              type="checkbox"
              checked={Boolean(typography.outline)}
              onChange={e => setTypo('outline', e.target.checked)}
            />
            Outline
          </label>
          <label className="tpl-vis-toggle">
            <input
              type="checkbox"
              checked={Boolean(typography.shadow)}
              onChange={e => setTypo('shadow', e.target.checked)}
            />
            Shadow
          </label>
        </div>

        {/* Template colors */}
        <div className="color-row">
          <div className="color-swatch-wrap">
            <input
              type="color"
              className="color-swatch"
              aria-label="Template text color"
              value={colors.text}
              onChange={e => setColor('text', e.target.value)}
            />
            <span className="color-label">Text<br /><small>{colors.text}</small></span>
          </div>
          <div className="color-swatch-wrap">
            <input
              type="color"
              className="color-swatch"
              aria-label="Template accent color"
              value={colors.accent}
              onChange={e => setColor('accent', e.target.value)}
            />
            <span className="color-label">Template accent<br /><small>{colors.accent}</small></span>
          </div>
          <div className="color-swatch-wrap">
            <input
              type="color"
              className="color-swatch"
              aria-label="Template background color"
              value={colors.background}
              onChange={e => setColor('background', e.target.value)}
            />
            <span className="color-label">Background<br /><small>{colors.background}</small></span>
          </div>
        </div>

        {/* Element visibility toggles */}
        <div className="brand-field">
          <span>Visible elements</span>
          <div className="tpl-vis-grid">
            {template.supportedFields.map(key => (
              <label key={key} className="tpl-vis-toggle">
                <input
                  type="checkbox"
                  checked={visibility[key] !== false}
                  onChange={e => setVis(key, e.target.checked)}
                />
                {FIELD_LABELS[key] ?? key}
              </label>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
