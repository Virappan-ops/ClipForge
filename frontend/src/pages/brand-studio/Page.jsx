import { useCallback, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useSession } from '../../services/session.js';
import { loadBrandLogo, loadBrandProxy, useBrandStudio } from '../../hooks/useBrandStudio.js';
import { BRAND_TEMPLATES, createTemplateState, getTemplateById } from '../../config/brandTemplates.js';
import BrandKitForm from '../../components/brand/BrandKitForm.jsx';
import BrandPreview from '../../components/brand/BrandPreview.jsx';
import BrandRendersPanel from '../../components/brand/BrandRendersPanel.jsx';
import TemplateGallery from '../../components/brand/TemplateGallery.jsx';
import TemplateControls from '../../components/brand/TemplateControls.jsx';
import ThumbnailForm from '../../components/brand/ThumbnailForm.jsx';
import { Empty } from '../../components/ui/StudioData.jsx';
import { Icon } from '../../components/ui/Identity.jsx';
import { Loading } from '../../components/ui/Feedback.jsx';
import '../../styles/brand-studio.css';

export default function BrandStudioPage() {
  const token = useSession(state => state.token);
  const owner = useSession(state => state.user?.id);
  const [params] = useSearchParams();
  return <Studio key={owner} token={token} initialRenderId={params.get('renderId') || ''} />;
}

function Studio({ token, initialRenderId }) {
  const loadLogo = useCallback((key, signal) => loadBrandLogo(token, key, signal), [token]);
  const loadProxy = useCallback((id, signal) => loadBrandProxy(token, id, signal), [token]);
  const studio = useBrandStudio(token, loadLogo, loadProxy, initialRenderId);

  // Live preview state mirrors the BrandKitForm values without mutating saved kit
  const [livePos, setLivePos] = useState(null);
  const [liveOpacity, setLiveOpacity] = useState(null);
  const [liveScale, setLiveScale] = useState(null);

  const [draft, setDraft] = useState(null);
  const templateState = draft?.kitId === studio.kitId ? draft.value :
    studio.kit?.template ?? createTemplateState(BRAND_TEMPLATES[0]);
  const activeTemplate = getTemplateById(templateState.templateId);

  function updateTemplateState(value) {
    setDraft({ kitId: studio.kitId, value });
  }

  async function saveTemplateKit(kind, data) {
    const updated = await studio.act(kind, data);
    if (kind === 'save' && updated) {
      setDraft(current => {
        if (current === draft) return null;
        if (current?.kitId === studio.kitId) return { ...current, kitId: updated.id };
        return current;
      });
    }
    return updated;
  }

  function handleSelectTemplate(tpl) {
    updateTemplateState(createTemplateState(tpl));
  }

  function handleResetTemplate() {
    updateTemplateState(createTemplateState(activeTemplate));
  }

  function handleKitChange(id) {
    studio.setKitId(id);
    setLivePos(null);
    setLiveOpacity(null);
    setLiveScale(null);
    setDraft(null);
  }

  const hasKits = studio.kits.length > 0;
  const isLoading = !token;

  return (
    <main className="studio-page brand-page" aria-label="Brand Studio">

      <div className="brand-heading">
        <div>
          <h1>Brand Studio</h1>
          <p>Browse creator templates, customize typography and copy, and manage brand kits and thumbnails.</p>
        </div>
      </div>

      {studio.error && (
        <p className="brand-error" role="alert" style={{ marginBottom: '1rem' }}>
          <Icon name="close" size={15} />{studio.error}
        </p>
      )}

      {isLoading ? (
        <Loading />
      ) : (
        <>
          <TemplateGallery
            selectedId={activeTemplate.id}
            onSelect={handleSelectTemplate}
            mediaSrc={studio.proxy?.src || '/desert-run.webp'}
            isVideo={Boolean(studio.proxy?.src)}
          />

          {/* Two-column: left = controls, right = 9:16 live preview */}
          <div className="brand-layout">
            <div>
              <TemplateControls
                template={activeTemplate}
                state={templateState}
                onChange={updateTemplateState}
                onReset={handleResetTemplate}
              />

              <BrandKitFormWithLive
                studio={{ ...studio, setKitId: handleKitChange, act: saveTemplateKit, templateState }}
                onLiveChange={{ setLivePos, setLiveOpacity, setLiveScale }}
              />
            </div>

            <BrandPreview
              kit={studio.kit}
              logo={studio.logo}
              proxy={studio.proxy}
              videoId={studio.videoId}
              template={activeTemplate}
              templateState={templateState}
              livePos={livePos}
              liveOpacity={liveOpacity}
              liveScale={liveScale}
              hasUnsavedTemplateDraft={draft !== null}
              activeRender={studio.activeRender}
              renderPreviewUrl={studio.renderPreviewUrl}
              renderError={studio.renderError}
              busy={studio.busy}
              onRender={() => studio.act('render', { kitId: studio.kitId })}
              onRetryRender={(id) => studio.act('retryRender', { id })}
              onDownloadRender={(id) => studio.act('downloadRender', { id })}
            />
          </div>

          {/* Thumbnail generator */}
          <div style={{ marginTop: '1.5rem' }}>
            <ThumbnailForm studio={studio} />
          </div>

          <div style={{ marginTop: '1.5rem' }}>
            <BrandRendersPanel
              renders={studio.renders}
              selectedRenderId={studio.activeRender?.id || ''}
              busy={studio.busy}
              onSelectRender={(render) => studio.selectRender(render)}
              onRetryRender={(id) => studio.act('retryRender', { id })}
              onDownloadRender={(id) => studio.act('downloadRender', { id })}
            />
          </div>

          {!hasKits && !studio.busy && (
            <div style={{ marginTop: '1rem' }}>
              <Empty icon="brand-studio" title="No brand kits yet">
                Fill in the brand kit form above and click <strong>Create kit</strong> to save your colors, logo and watermark.
              </Empty>
            </div>
          )}
        </>
      )}
    </main>
  );
}

function BrandKitFormWithLive({ studio, onLiveChange }) {
  function handleChange(event) {
    const { name, value } = event.target;
    if (name === 'position') onLiveChange.setLivePos(value);
    if (name === 'opacity') onLiveChange.setLiveOpacity(Number(value));
    if (name === 'scale') onLiveChange.setLiveScale(Number(value));
  }

  return (
    <div onChange={handleChange}>
      <BrandKitForm studio={studio} />
    </div>
  );
}
