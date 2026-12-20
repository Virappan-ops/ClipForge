import { useState } from 'react';
import TemplateRenderer from './TemplateRenderer.jsx';
import { describeRenderStage } from '../../services/brand.js';
import { Icon } from '../ui/Identity.jsx';
import { Button } from '../ui/Surfaces.jsx';
import '../../styles/brand-studio.css';
import '../../styles/brand-templates.css';

/**
 * Live 9:16 Brand Studio preview stage rendering the active template,
 * editable copy/typography, authenticated media (when selected), and kit watermark.
 */
export default function BrandPreview({
  kit,
  logo,
  proxy,
  videoId,
  template,
  templateState,
  livePos,
  liveOpacity,
  liveScale,
  hasUnsavedTemplateDraft = false,
  activeRender = null,
  renderPreviewUrl = '',
  renderError = '',
  busy = '',
  onRender,
  onRetryRender,
  onDownloadRender,
}) {
  const [showSafeArea, setShowSafeArea] = useState(true);

  const pos = livePos ?? kit?.watermark?.pos ?? 'top-right';
  const opacity = liveOpacity != null ? liveOpacity / 100 : (kit?.watermark?.opacity ?? 0.7);
  const scale = liveScale != null ? liveScale / 100 : (kit?.watermark?.scale ?? 0.15);

  const mediaSrc = proxy?.src || '/desert-run.webp';
  const isVideo = Boolean(proxy?.src);

  const stageInfo = describeRenderStage(activeRender);
  const sameSelection = Boolean(
    activeRender && videoId && kit?.id &&
    String(activeRender.videoId) === String(videoId) &&
    String(activeRender.brandKitId) === String(kit.id),
  );
  const selectionBlocked = Boolean(sameSelection && stageInfo?.isInFlight);

  return (
    <div className="preview-pane">
      <div className="preview-card">
        <header>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
            aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <path d="M3 9h18M9 9v12" />
          </svg>
          <h2>Live Preview</h2>
          <span className="tpl-preview-only-pill">9:16</span>
        </header>

        <div className="tpl-stage-wrap">
          <div className="tpl-stage-frame">
            <TemplateRenderer
              template={template}
              state={templateState}
              mediaSrc={mediaSrc}
              isVideo={isVideo}
              showSafeArea={showSafeArea}
              watermark={{ pos, opacity, scale, logoSrc: logo?.src }}
            />
          </div>

          <div className="tpl-stage-tools">
            <span>{isVideo ? 'Using selected proxy video' : 'Demo media: desert-run.webp'}</span>
            <label className="tpl-vis-toggle" style={{ padding: '.18rem .45rem' }}>
              <input
                type="checkbox"
                checked={showSafeArea}
                onChange={e => setShowSafeArea(e.target.checked)}
              />
              Safe area
            </label>
          </div>

          <p className="preview-hint" style={{ marginTop: 0 }}>
            {logo?.src
              ? 'Watermark shown at kit position, opacity and scale.'
              : 'Upload a PNG logo in your kit to preview watermark placement.'}
          </p>

          <div className="brand-render-box">
            <div className="brand-render-head">
              <strong>Branded Video Export (9:16 MP4)</strong>
              {stageInfo && (
                <span className="kit-badge" data-tone={stageInfo.tone}>
                  {stageInfo.badge}
                </span>
              )}
            </div>

            {activeRender && (
              <p className="brand-info" data-testid="brand-render-meta">
                {activeRender.title}
                {activeRender.videoTitle ? ` · ${activeRender.videoTitle}` : ''}
                {activeRender.kitName ? ` · Kit: ${activeRender.kitName}` : ''}
              </p>
            )}

            {hasUnsavedTemplateDraft && (
              <p className="brand-info" role="status">
                You have unsaved template edits. Save the Brand Kit before rendering so exports include your changes.
              </p>
            )}

            {(!videoId || !kit?.id) && (
              <p className="brand-info">
                Select a source video (in Thumbnail generator or AI Studio) and a saved Brand Kit to render an MP4.
              </p>
            )}

            {stageInfo?.showProgressBar && (
              <div
                className="brand-render-progress"
                aria-label={stageInfo.indeterminate ? `${stageInfo.badge} status` : 'Render progress'}
              >
                <div
                  className={`brand-render-bar${stageInfo.indeterminate ? ' is-indeterminate' : ''}`}
                  style={stageInfo.indeterminate ? undefined : { width: `${Math.min(100, Math.max(2, Number(stageInfo.percent) || 0))}%` }}
                />
              </div>
            )}

            {stageInfo?.note && stageInfo.kind !== 'failed' && (
              <p className={stageInfo.tone === 'error' ? 'brand-error' : 'brand-info'} role="status">
                {stageInfo.note}
              </p>
            )}

            {(renderError || activeRender?.error) && (
              <p className="brand-error" role="alert">
                <Icon name="close" size={14} /> {renderError || activeRender.error}
              </p>
            )}

            <div className="brand-actions">
              <Button
                type="button"
                variant="primary"
                disabled={!videoId || !kit?.id || Boolean(busy) || selectionBlocked}
                onClick={() => onRender?.()}
              >
                {selectionBlocked
                  ? <><span className="brand-spinner" /> {stageInfo.buttonLabel}</>
                  : <><Icon name="download" size={15} /> Render Branded Video</>}
              </Button>

              {activeRender?.canRetry && (
                <Button type="button" variant="secondary" disabled={Boolean(busy)} onClick={() => onRetryRender?.(activeRender.id)}>
                  Retry
                </Button>
              )}

              {activeRender?.status === 'ready' && (
                <Button type="button" variant="secondary" disabled={Boolean(busy)} onClick={() => onDownloadRender?.(activeRender.id)}>
                  <Icon name="download" size={15} /> Download MP4
                </Button>
              )}
            </div>

            {activeRender?.status === 'ready' && renderPreviewUrl && (
              <video controls src={renderPreviewUrl} className="brand-render-video" />
            )}

            <p className="preview-hint" style={{ marginTop: 0, textAlign: 'left' }}>
              FFmpeg renders H.264/AAC MP4 at 1080×1920 with mapped Windows TTF fonts, crisp corners, and full-frame layout geometry.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
