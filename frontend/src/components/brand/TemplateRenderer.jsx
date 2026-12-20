import { FONT_MAP } from '../../config/brandTemplates.js';
import '../../styles/brand-fonts.css';
import '../../styles/brand-templates.css';

const WATERMARK_POS = {
  'top-left': { top: '8%', left: '6%' },
  'top-right': { top: '8%', right: '6%' },
  'bottom-left': { bottom: '12%', left: '6%' },
  'bottom-right': { bottom: '12%', right: '6%' },
};

function hexToRgba(hex, opacityPct) {
  const clean = String(hex || '#141614').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const r = parseInt(full.slice(0, 2), 16) || 0;
  const g = parseInt(full.slice(2, 4), 16) || 0;
  const b = parseInt(full.slice(4, 6), 16) || 0;
  const a = Math.max(0, Math.min(1, Number(opacityPct ?? 100) / 100));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function MediaSlot({ mediaSrc, isVideo, overlayColor, style }) {
  return (
    <div className="tpl-media-layer" style={style}>
      {isVideo && mediaSrc ? (
        <video src={mediaSrc} muted playsInline autoPlay loop />
      ) : (
        <img src={mediaSrc || '/desert-run.webp'} alt="Template media preview" />
      )}
      {overlayColor && <div className="tpl-media-dim" style={{ background: overlayColor }} />}
    </div>
  );
}

/**
 * Shared data-driven 9:16 template renderer used by both TemplateGallery cards and the main preview stage.
 */
export default function TemplateRenderer({
  template,
  state,
  mediaSrc,
  isVideo = false,
  watermark,
  showSafeArea = false,
  compact = false,
}) {
  const content = state?.content ?? template.content;
  const typo = state?.typography ?? template.typography;
  const colors = state?.colors ?? template.colors;
  const vis = state?.visibility ?? template.visibility;
  const splitRatio = state?.splitRatio ?? template.layout.splitRatio ?? 56;

  const headFont = FONT_MAP[typo.headlineFont]?.stack ?? "'Inter', sans-serif";
  const bodyFont = FONT_MAP[typo.bodyFont]?.stack ?? "'Inter', sans-serif";

  // Convert px-like scale (16–40) to container-query width units (cqw) so cards and stage scale identically
  const headSizeCqw = `${((typo.headlineSize ?? 24) * 0.42).toFixed(2)}cqw`;
  const textShadow = [
    typo.shadow ? '0 2px 10px rgba(0,0,0,0.65)' : '',
    typo.outline ? '-1px -1px 0 rgba(0,0,0,0.85), 1px -1px 0 rgba(0,0,0,0.85), -1px 1px 0 rgba(0,0,0,0.85), 1px 1px 0 rgba(0,0,0,0.85)' : '',
  ].filter(Boolean).join(', ') || undefined;

  const headlineStyle = {
    fontFamily: headFont,
    fontSize: headSizeCqw,
    fontWeight: typo.headlineWeight ?? 700,
    letterSpacing: `${typo.letterSpacing ?? 0}em`,
    lineHeight: typo.lineHeight ?? 1.05,
    textAlign: typo.textAlign ?? 'left',
    textShadow,
    color: colors.text,
  };

  const blockAlignStyle = {
    textAlign: typo.textAlign ?? 'left',
    justifyItems: typo.textAlign === 'center' ? 'center' : typo.textAlign === 'right' ? 'end' : 'start',
  };

  const variant = template.layout.variant;
  const bgRgba = hexToRgba(colors.background, colors.bgOpacity);
  const wmPos = WATERMARK_POS[watermark?.pos ?? 'top-right'] ?? WATERMARK_POS['top-right'];
  const wmSize = `${Math.round((watermark?.scale ?? 0.15) * 100)}%`;
  const wmOpacity = watermark?.opacity ?? 0.7;

  const initials = (content.creatorName || 'CF')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map(p => p[0])
    .join('')
    .toUpperCase();

  const renderBadge = () => vis.badge && content.badge && (
    <span className="tpl-badge" style={{ color: colors.accent }}>{content.badge}</span>
  );
  const renderCategory = () => vis.category && content.category && (
    <span className="tpl-category" style={{ color: colors.accent }}>{content.category}</span>
  );
  const renderHeadline = () => vis.headline && content.headline && (
    <h3 className="tpl-headline" style={headlineStyle}>{content.headline}</h3>
  );
  const renderSubtitle = () => vis.subtitle && content.subtitle && (
    <p className="tpl-subtitle" style={{ color: colors.text, textAlign: typo.textAlign }}>{content.subtitle}</p>
  );
  const renderCaption = () => vis.caption && content.caption && (
    <p className="tpl-caption" style={{ color: colors.text, textAlign: typo.textAlign }}>{content.caption}</p>
  );
  const renderRule = () => vis.accentRule && (
    <span className="tpl-rule" style={{ background: colors.accent }} />
  );

  function renderVariant() {
    switch (variant) {
      case 'editorial-cover':
        return (
          <>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderBadge()}
              {renderRule()}
              {renderHeadline()}
              {renderSubtitle()}
            </div>
            <div className="tpl-editorial-foot" style={{ color: colors.text }}>
              {vis.category && <span className="tpl-category" style={{ color: colors.accent }}>{content.category}</span>}
              {vis.creatorName && <span className="tpl-creator">{content.creatorName}</span>}
            </div>
          </>
        );

      case 'social-card':
        return (
          <div className="tpl-social-shell" style={{ background: colors.background, color: colors.text }}>
            {(vis.creatorName || vis.handle) && (
              <div className="tpl-social-head">
                <span className="tpl-avatar-dot" style={{ background: colors.accent, color: '#fff' }}>{initials}</span>
                <div style={{ minWidth: 0 }}>
                  {vis.creatorName && <div className="tpl-creator">{content.creatorName}</div>}
                  {vis.handle && <div className="tpl-handle">{content.handle}</div>}
                </div>
              </div>
            )}
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-social-foot" style={blockAlignStyle}>
              {renderCategory()}
              {renderHeadline()}
              {renderCaption()}
            </div>
          </div>
        );

      case 'letterbox':
        return (
          <>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} overlayColor="rgba(0,0,0,0.22)" />
            <div className="tpl-cinema-top" style={{ color: colors.text }}>
              {renderBadge()}
              {vis.creatorName && <span className="tpl-creator" style={{ letterSpacing: '.1em' }}>{content.creatorName}</span>}
            </div>
            <div className="tpl-cinema-bottom tpl-text-block" style={blockAlignStyle}>
              {renderRule()}
              {renderHeadline()}
              {renderSubtitle()}
            </div>
          </>
        );

      case 'swiss-grid':
        return (
          <>
            <div className="tpl-swiss-top tpl-text-block" style={blockAlignStyle}>
              {renderBadge()}
              {renderHeadline()}
              {renderSubtitle()}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-swiss-foot" style={{ color: colors.text }}>
              {renderCategory()}
              {renderRule()}
            </div>
          </>
        );

      case 'glass-float':
        return (
          <>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            {vis.category && content.category && (
              <div className="tpl-glass-pill" style={{ background: bgRgba, color: colors.accent }}>
                <span className="tpl-category" style={{ color: colors.accent }}>{content.category}</span>
              </div>
            )}
            <div className="tpl-glass-card tpl-text-block" style={{ ...blockAlignStyle, background: bgRgba, color: colors.text }}>
              {renderHeadline()}
              {renderSubtitle()}
              {vis.handle && content.handle && <span className="tpl-handle" style={{ color: colors.accent }}>{content.handle}</span>}
            </div>
          </>
        );

      case 'bold-poster':
        return (
          <>
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderBadge()}
              {renderHeadline()}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-poster-strip" style={{ background: colors.accent, color: '#111210' }}>
              {vis.subtitle && <span className="tpl-badge" style={{ color: '#111210' }}>{content.subtitle}</span>}
              {vis.creatorName && <span className="tpl-creator" style={{ color: '#111210' }}>{content.creatorName}</span>}
            </div>
          </>
        );

      case 'collage-layered':
        return (
          <>
            <div className="tpl-collage-plate" style={{ background: colors.accent }} />
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-collage-top" style={{ color: colors.text }}>
              {renderBadge()}
              {renderCategory()}
            </div>
            <div className="tpl-collage-bottom tpl-text-block" style={blockAlignStyle}>
              {renderRule()}
              {renderHeadline()}
              {renderCaption()}
              {vis.handle && content.handle && <span className="tpl-handle">{content.handle}</span>}
            </div>
          </>
        );

      case 'luxury-frame':
        return (
          <div className="tpl-luxury-border" style={{ color: colors.accent }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              {renderBadge()}
              {vis.creatorName && <span className="tpl-creator" style={{ color: colors.text }}>{content.creatorName}</span>}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-text-block" style={{ ...blockAlignStyle, paddingTop: '1cqw' }}>
              {renderHeadline()}
              {renderSubtitle()}
            </div>
          </div>
        );

      case 'creator-post':
        return (
          <>
            {(vis.creatorName || vis.handle) && (
              <div className="tpl-post-head" style={{ color: colors.text }}>
                <span className="tpl-avatar-dot" style={{ background: colors.accent, color: '#111' }}>{initials}</span>
                <div>
                  {vis.creatorName && <div className="tpl-creator">{content.creatorName}</div>}
                  {vis.handle && <div className="tpl-handle">{content.handle}</div>}
                </div>
              </div>
            )}
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderCaption()}
              {renderCategory()}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
          </>
        );

      case 'kinetic-stagger':
        return (
          <>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} overlayColor={bgRgba} />
            <div className="tpl-text-block" style={{ color: colors.text }}>
              {renderCategory()}
            </div>
            <div className="tpl-kinetic-center tpl-text-block" style={blockAlignStyle}>
              {renderHeadline()}
              {vis.subtitle && content.subtitle && (
                <span className="tpl-kinetic-sub" style={{ background: colors.accent, color: '#121211', fontSize: '4.5cqw' }}>
                  {content.subtitle}
                </span>
              )}
            </div>
            <div className="tpl-text-block" style={{ color: colors.text }}>
              {renderRule()}
              {renderBadge()}
            </div>
          </>
        );

      case 'retro-badge':
        return (
          <div className="tpl-retro-inner" style={{ color: colors.text, borderColor: colors.text }}>
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderBadge()}
              {renderHeadline()}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '2cqw' }}>
              {renderSubtitle()}
              {vis.creatorName && (
                <span className="tpl-badge" style={{ background: colors.accent, color: '#fff', padding: '1.2cqw 2.4cqw', borderRadius: '3px' }}>
                  {content.creatorName}
                </span>
              )}
            </div>
          </div>
        );

      case 'spotlight-bleed':
        return (
          <>
            <MediaSlot
              mediaSrc={mediaSrc}
              isVideo={isVideo}
              overlayColor={`linear-gradient(180deg, transparent 32%, ${bgRgba} 92%)`}
            />
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderCategory()}
              {renderRule()}
              {renderHeadline()}
              {renderSubtitle()}
            </div>
          </>
        );

      case 'split-dual':
        return (
          <>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} style={{ height: `${splitRatio}%` }} />
            <div className="tpl-split-body" style={{ background: colors.background, color: colors.text }}>
              <div className="tpl-text-block" style={blockAlignStyle}>
                {renderCategory()}
                {renderHeadline()}
                {renderSubtitle()}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                {renderRule()}
                {vis.handle && content.handle && <span className="tpl-handle">{content.handle}</span>}
              </div>
            </div>
          </>
        );

      case 'studio-strip':
        return (
          <>
            <div className="tpl-studio-top" style={{ color: colors.text }}>
              {vis.creatorName && <span className="tpl-creator">{content.creatorName}</span>}
              {vis.category && content.category && (
                <span className="tpl-studio-pill" style={{ background: colors.accent, color: '#141614' }}>
                  {content.category}
                </span>
              )}
            </div>
            <MediaSlot mediaSrc={mediaSrc} isVideo={isVideo} />
            <div className="tpl-text-block" style={blockAlignStyle}>
              {renderRule()}
              {renderHeadline()}
              {renderCaption()}
            </div>
          </>
        );

      case 'signature-script':
      default:
        return (
          <>
            <MediaSlot
              mediaSrc={mediaSrc}
              isVideo={isVideo}
              overlayColor={`linear-gradient(180deg, rgba(0,0,0,0.22) 0%, ${bgRgba} 95%)`}
            />
            <div className="tpl-sig-top tpl-text-block" style={blockAlignStyle}>
              {renderBadge()}
            </div>
            <div className="tpl-sig-bottom tpl-text-block" style={blockAlignStyle}>
              {renderHeadline()}
              {renderSubtitle()}
              {vis.creatorName && content.creatorName && (
                <span className="tpl-creator" style={{ color: colors.accent }}>{content.creatorName}</span>
              )}
            </div>
          </>
        );
    }
  }

  return (
    <div
      className={`tpl-canvas tpl-v-${variant}`}
      style={{
        background: colors.frameBg || colors.background,
        color: colors.text,
        fontFamily: bodyFont,
        justifyContent:
          variant === 'editorial-cover' || variant === 'letterbox' || variant === 'swiss-grid' ||
          variant === 'glass-float' || variant === 'bold-poster' || variant === 'collage-layered' ||
          variant === 'kinetic-stagger' || variant === 'studio-strip' || variant === 'signature-script'
            ? undefined
            : typo.textPosition === 'top'
              ? 'flex-start'
              : typo.textPosition === 'center'
                ? 'center'
                : 'flex-end',
      }}
    >
      {renderVariant()}

      {showSafeArea && <div className="tpl-safe-guide" aria-hidden="true" />}

      {!compact && watermark && (
        <div
          className="tpl-watermark"
          style={{
            ...wmPos,
            width: wmSize,
            opacity: wmOpacity,
          }}
        >
          {watermark.logoSrc ? (
            <img src={watermark.logoSrc} alt="Watermark preview" />
          ) : (
            <div className="tpl-watermark-placeholder">LOGO</div>
          )}
        </div>
      )}
    </div>
  );
}
