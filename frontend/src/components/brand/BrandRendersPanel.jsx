import { describeRenderStage } from '../../services/brand.js';
import { Icon } from '../ui/Identity.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { Empty, dateLabel } from '../ui/StudioData.jsx';

export default function BrandRendersPanel({
  renders = [],
  selectedRenderId = '',
  busy = false,
  onSelectRender,
  onRetryRender,
  onDownloadRender,
}) {
  return (
    <section className="brand-panel brand-renders-panel" aria-label="Branded Video Renders">
      <header>
        <Icon name="layers" size={18} />
        <h2>Branded Video Renders</h2>
        {renders.length > 0 && <span className="kit-badge">{renders.length}</span>}
      </header>
      <div className="panel-body">
        {renders.length === 0 ? (
          <Empty icon="brand-studio" title="No branded renders yet">
            <p>Choose a video and saved Brand Kit to queue a 9:16 branded MP4 render.</p>
          </Empty>
        ) : (
          <div className="brand-render-list">
            {renders.map((render) => {
              const stageInfo = describeRenderStage(render);
              const isSelected = String(render.id) === String(selectedRenderId);
              return (
                <article
                  key={render.id}
                  className="brand-render-row"
                  data-selected={isSelected || undefined}
                >
                  <div className="brand-render-row-head">
                    <div>
                      <strong>{render.title || 'Branded MP4'}</strong>
                      <small>
                        {[
                          render.videoTitle || 'Source video',
                          render.kitName ? `Kit: ${render.kitName}` : null,
                          render.templateId ? `Template: ${render.templateId}` : null,
                          dateLabel(render.updatedAt || render.createdAt, true),
                        ].filter(Boolean).join(' · ')}
                      </small>
                    </div>
                    <span className="kit-badge" data-tone={stageInfo.tone}>
                      {stageInfo.badge}
                    </span>
                  </div>

                  {stageInfo.showProgressBar && (
                    <div className="brand-render-progress" aria-label={`${render.title} progress`}>
                      <div
                        className={`brand-render-bar${stageInfo.indeterminate ? ' is-indeterminate' : ''}`}
                        style={stageInfo.indeterminate ? undefined : { width: `${Math.min(100, Math.max(2, Number(stageInfo.percent) || 0))}%` }}
                      />
                    </div>
                  )}

                  {stageInfo.note && (
                    <p className={stageInfo.tone === 'error' ? 'brand-error' : 'brand-info'}>
                      {stageInfo.note}
                    </p>
                  )}

                  <div className="brand-actions">
                    <Button
                      type="button"
                      variant={isSelected ? 'secondary' : 'outline'}
                      onClick={() => onSelectRender?.(render)}
                    >
                      {isSelected ? 'Inspecting' : 'Inspect'}
                    </Button>
                    {render.status === 'ready' && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={Boolean(busy)}
                        onClick={() => onDownloadRender?.(render.id)}
                      >
                        <Icon name="download" size={14} /> Download MP4
                      </Button>
                    )}
                    {render.canRetry && (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={Boolean(busy)}
                        onClick={() => onRetryRender?.(render.id)}
                      >
                        <Icon name="refresh" size={14} /> Retry
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}
