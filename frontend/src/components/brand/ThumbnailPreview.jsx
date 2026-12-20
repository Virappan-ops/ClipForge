import { FONT_MAP } from '../../config/brandTemplates.js';
import { ASPECT_RATIO_MAP } from '../../../../shared/thumbnailTemplates.mjs';
import '../../styles/brand-fonts.css';
import '../../styles/brand-studio.css';

function contrastingText(hex) {
  const clean = String(hex || '#141414').replace('#', '');
  const r = Number.parseInt(clean.slice(0, 2), 16) || 0;
  const g = Number.parseInt(clean.slice(2, 4), 16) || 0;
  const b = Number.parseInt(clean.slice(4, 6), 16) || 0;
  return (r * 299 + g * 587 + b * 114) / 1000 > 155 ? '#121212' : '#FFFFFF';
}

function clamp(n, lo, hi) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;
}

function posStyles(position, align) {
  const justifyContent = position === 'top' ? 'flex-start' : position === 'center' ? 'center' : 'flex-end';
  const alignItems = align === 'left' ? 'flex-start' : align === 'right' ? 'flex-end' : 'center';
  return { justifyContent, alignItems, textAlign: align };
}

/**
 * Pure presentational thumbnail preview matching backend FFmpeg composition across 9:16, 16:9, and 1:1.
 */
export default function ThumbnailPreview({
  state,
  frameSrc = '/desert-run.webp',
  watermark = null,
  compact = false,
}) {
  const styleId = state?.template || 'cinematic';
  const ratioInfo = ASPECT_RATIO_MAP[state?.aspectRatio] ?? ASPECT_RATIO_MAP['9:16'];
  const ratioCss = state?.aspectRatio === '16:9' ? '16 / 9' : state?.aspectRatio === '1:1' ? '1 / 1' : '9 / 16';
  const shortEdge = Math.min(ratioInfo.width, ratioInfo.height);
  const scaleFactor = shortEdge / 1080;

  const fontMeta = FONT_MAP[state?.headlineFont] ?? FONT_MAP.Inter;
  const headSize = clamp(state?.headlineSize ?? 64, 28, 110);
  const headCqw = (((headSize * 1.08 * scaleFactor) / ratioInfo.width) * 100).toFixed(2);
  const subCqw = (((Math.max(16, Math.round(headSize * 0.34)) * scaleFactor) / ratioInfo.width) * 100).toFixed(2);

  const align = state?.textAlign || 'center';
  const pos = state?.textPosition || 'bottom';
  const alpha = clamp(state?.overlayOpacity ?? 75, 0, 100) / 100;
  const cropX = clamp(state?.cropX ?? 50, 0, 100);
  const cropY = clamp(state?.cropY ?? 50, 0, 100);
  const accent = state?.accentColor || '#D8A657';
  const textColor = state?.textColor || '#FFFFFF';
  const headline = (state?.title || (compact ? styleId.replace('-', ' ').toUpperCase() : 'CLIPFORGE HIGHLIGHT')).trim();
  const subtitle = (state?.subtitle || '').trim();

  const textShadowParts = [];
  if (state?.outline) {
    textShadowParts.push(
      '0.14em 0 0 rgba(0,0,0,.92)', '-0.14em 0 0 rgba(0,0,0,.92)',
      '0 0.14em 0 rgba(0,0,0,.92)', '0 -0.14em 0 rgba(0,0,0,.92)',
    );
  }
  if (state?.shadow) {
    textShadowParts.push('0 0.18em 0.45em rgba(0,0,0,.85)');
  }

  const headStyle = {
    fontFamily: fontMeta.stack,
    fontWeight: state?.headlineWeight ?? 700,
    fontSize: `clamp(${compact ? '8px' : '11px'}, ${headCqw}cqw, ${compact ? '18px' : '46px'})`,
    lineHeight: 1.08,
    color: styleId === 'bold-impact' && !state?.textColor ? contrastingText(accent) : textColor,
    textShadow: textShadowParts.join(', ') || 'none',
    wordBreak: 'break-word',
  };

  const subStyle = {
    fontFamily: FONT_MAP.Inter.stack,
    fontWeight: 700,
    fontSize: `clamp(${compact ? '6px' : '9px'}, ${subCqw}cqw, ${compact ? '11px' : '18px'})`,
    letterSpacing: '0.1em',
    textTransform: 'uppercase',
    color: styleId === 'bold-impact' ? contrastingText(accent) : accent,
    textShadow: state?.shadow ? '0 1px 4px rgba(0,0,0,.8)' : 'none',
  };

  const imgStyle = { objectPosition: `${cropX}% ${cropY}%` };
  const isFramed = styleId === 'luxury-editorial' || styleId === 'minimal' || styleId === 'retro';
  const matBg = styleId === 'luxury-editorial' ? '#141311' : styleId === 'minimal' ? '#F4F2EC' : styleId === 'retro' ? '#F2E8D5' : '#0D0E10';
  const matPad = isFramed ? (compact ? '6%' : '5.5%') : 0;

  let overlayBg = 'transparent';
  if (styleId === 'cinematic') {
    const dir = pos === 'top' ? 'to bottom' : pos === 'center' ? 'to top' : 'to top';
    overlayBg = `linear-gradient(${dir}, rgba(7,8,10,${(alpha * 0.92).toFixed(2)}) 0%, rgba(7,8,10,${(alpha * 0.45).toFixed(2)}) 45%, transparent 82%)`;
  } else if (styleId === 'gaming-hype') {
    overlayBg = `linear-gradient(to top, rgba(8,10,16,${Math.max(0.45, alpha).toFixed(2)}) 0%, rgba(8,10,16,0.12) 55%, rgba(8,10,16,${(alpha * 0.55).toFixed(2)}) 100%)`;
  } else if (styleId === 'versus') {
    overlayBg = `linear-gradient(to top, rgba(11,13,18,${Math.max(0.55, alpha).toFixed(2)}) 0%, transparent 45%)`;
  } else if (styleId === 'bold-impact') {
    overlayBg = `rgba(9,10,11,${(alpha * 0.45).toFixed(2)})`;
  }

  const wmPos = watermark?.pos || 'top-right';
  const wmStyle = state?.useWatermark && watermark?.logoSrc ? {
    opacity: watermark.opacity ?? 0.75,
    width: `${Math.round((watermark.scale ?? 0.14) * 100)}%`,
    top: wmPos.startsWith('top') ? '3.5%' : undefined,
    bottom: wmPos.startsWith('bottom') ? '3.5%' : undefined,
    left: wmPos.endsWith('left') ? '3.5%' : undefined,
    right: wmPos.endsWith('right') ? '3.5%' : undefined,
  } : null;

  const textBlockPos = posStyles(pos, align);

  return (
    <div
      className={`thumb-canvas thumb-style-${styleId}`}
      style={{
        aspectRatio: ratioCss,
        backgroundColor: matBg,
        padding: matPad,
      }}
    >
      {/* Framed media container vs full bleed */}
      <div
        className="thumb-media-box"
        style={isFramed ? {
          height: pos === 'top' ? '64%' : '62%',
          order: pos === 'top' ? 2 : 0,
          border: styleId === 'retro' ? `2px solid #231E18` : styleId === 'luxury-editorial' ? `1px solid ${accent}` : 'none',
        } : undefined}
      >
        <img src={frameSrc || '/desert-run.webp'} alt="" style={imgStyle} />
        <div className="thumb-scrim" style={{ background: overlayBg }} />

        {styleId === 'cinematic' && (
          <div className="thumb-inset-frame" style={{ borderColor: accent }} />
        )}
        {styleId === 'gaming-hype' && (
          <>
            <div className="thumb-rail thumb-rail-left" style={{ backgroundColor: accent }} />
            <div className="thumb-rail thumb-rail-right" style={{ backgroundColor: accent }} />
          </>
        )}
        {styleId === 'versus' && (
          <>
            <div className="thumb-vs-rail-left" style={{ backgroundColor: accent }} />
            <div className="thumb-vs-rail-right" />
            <div className="thumb-vs-badge">VS</div>
          </>
        )}
      </div>

      {styleId === 'luxury-editorial' && (
        <div className="thumb-lux-border" style={{ borderColor: accent }} />
      )}
      {styleId === 'retro' && (
        <div className="thumb-retro-border" />
      )}

      {/* Typography layer */}
      {styleId === 'bold-impact' ? (
        <div className="thumb-text-layer" style={{ ...textBlockPos, padding: 0 }}>
          <div className="thumb-impact-slab" style={{ backgroundColor: accent, alignItems: textBlockPos.alignItems, textAlign: align }}>
            {subtitle && <span style={subStyle}>{subtitle}</span>}
            <span style={headStyle}>{headline}</span>
          </div>
        </div>
      ) : styleId === 'glass-modern' ? (
        <div className="thumb-text-layer" style={textBlockPos}>
          <div
            className="thumb-glass-card"
            style={{
              backgroundColor: `rgba(20, 26, 33, ${Math.max(0.35, alpha).toFixed(2)})`,
              alignItems: textBlockPos.alignItems,
              textAlign: align,
            }}
          >
            {subtitle && <span style={subStyle}>{subtitle}</span>}
            <span style={headStyle}>{headline}</span>
          </div>
        </div>
      ) : styleId === 'clutch' ? (
        <div className="thumb-text-layer" style={{ ...textBlockPos, padding: 0 }}>
          <div
            className="thumb-clutch-band"
            style={{
              backgroundColor: `rgba(0, 0, 0, ${Math.max(0.45, alpha).toFixed(2)})`,
              borderLeftColor: accent,
              alignItems: textBlockPos.alignItems,
              textAlign: align,
            }}
          >
            {subtitle && <span style={subStyle}>{subtitle}</span>}
            <span style={headStyle}>{headline}</span>
          </div>
        </div>
      ) : styleId === 'highlight' ? (
        <div className="thumb-text-layer" style={{ ...textBlockPos, padding: 0 }}>
          <div
            className="thumb-highlight-band"
            style={{
              backgroundColor: accent,
              opacity: Math.max(0.75, alpha),
              alignItems: textBlockPos.alignItems,
              textAlign: align,
            }}
          >
            {subtitle && <span style={{ ...subStyle, color: contrastingText(accent) }}>{subtitle}</span>}
            <span style={{ ...headStyle, color: state?.textColor || contrastingText(accent) }}>{headline}</span>
          </div>
        </div>
      ) : (
        <div
          className={isFramed ? 'thumb-mat-caption' : 'thumb-text-layer'}
          style={{
            ...(isFramed ? { order: pos === 'top' ? 0 : 2, alignItems: textBlockPos.alignItems, textAlign: align } : textBlockPos),
          }}
        >
          {styleId === 'minimal' && <span className="thumb-rule" style={{ backgroundColor: accent }} />}
          {styleId === 'gaming-hype' && subtitle && (
            <span className="thumb-hype-pill" style={{ backgroundColor: accent, color: contrastingText(accent), ...subStyle, fontSize: undefined }}>
              {subtitle}
            </span>
          )}
          {styleId !== 'gaming-hype' && subtitle && (
            <span style={subStyle}>{subtitle}</span>
          )}
          <span style={headStyle}>{headline}</span>
        </div>
      )}

      {wmStyle && (
        <div className="tpl-watermark" style={wmStyle}>
          <img src={watermark.logoSrc} alt="" />
        </div>
      )}
    </div>
  );
}
