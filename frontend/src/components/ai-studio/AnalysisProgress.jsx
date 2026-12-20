import { useState } from 'react';
import { Status } from '../ui/StudioData.jsx';
import { Icon } from '../ui/Identity.jsx';
import { IngestChips, formatElapsed } from '../ui/IngestChips.jsx';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Button } from '../ui/Surfaces.jsx';
import Panel from './Panel.jsx';
import { buildAnalysisPayload } from '../../hooks/useAiStudio.js';

const labels = {
  transcribe: 'Transcription',
  scenes: 'Scene detection',
  signals: 'Signals and candidates',
  vision: 'Vision',
  score: 'Scoring',
  rerank: 'Rerank',
};
const standardStages = ['transcribe', 'scenes', 'signals', 'score'];
const enhancedStages = ['transcribe', 'scenes', 'signals', 'vision', 'score'];

function capabilityText(name, cap) {
  if (!cap) return `${name}: checking`;
  const model = cap.model ? ` (${cap.model})` : '';
  const stateLabel = (cap.status || (cap.available ? 'available' : 'unavailable')).replaceAll('_', ' ');
  return `${name}${model}: ${stateLabel}${cap.reason ? ` · ${cap.reason}` : ''}`;
}

function enhancedModeLabel(capabilities) {
  if (!capabilities || capabilities.enhancedAvailable) {
    return 'Enhanced AI Analysis (Live Vision & Rerank)';
  }
  const gpuStatus = capabilities.gpu?.status;
  if (gpuStatus === 'recovery_required') {
    return 'Enhanced AI Analysis (GPU recovery required — fallback ready)';
  }
  if (gpuStatus === 'busy') {
    return 'Enhanced AI Analysis (GPU busy — fallback ready)';
  }
  return 'Enhanced AI Analysis (Local models unavailable — fallback ready)';
}

const PREF_STORAGE_KEY = 'clipforge.generationPrefs.v1';

function loadRememberedPrefs() {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const raw = window.localStorage.getItem(PREF_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveRememberedPrefs(prefs) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(PREF_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export default function AnalysisProgress({
  run,
  active,
  ready,
  video = null,
  ingestTask = null,
  loading,
  error,
  retryPoll,
  mutation,
  start,
  capabilities,
  brandKits = [],
}) {
  const savedPrefs = run?.preferences ?? null;
  const remembered = loadRememberedPrefs();
  const [modeOverride, setModeOverride] = useState(() => (savedPrefs ? null : remembered?.mode ?? null));
  const [targetCount, setTargetCount] = useState(() => (
    savedPrefs?.targetCount ? String(savedPrefs.targetCount) : (remembered?.targetCount || 'auto')
  ));
  const [durationPreset, setDurationPreset] = useState(() => savedPrefs?.durationPreset || remembered?.durationPreset || '30-60');
  const [contentProfile, setContentProfile] = useState(() => savedPrefs?.contentProfile || remembered?.contentProfile || 'gaming');
  const [layout, setLayout] = useState(() => savedPrefs?.layout || remembered?.layout || 'gameplay_full');
  const [autoCaptions, setAutoCaptions] = useState(() => savedPrefs?.autoCaptions ?? remembered?.autoCaptions ?? true);
  const [brandKitId, setBrandKitId] = useState(() => savedPrefs?.brandKitId || remembered?.brandKitId || '');
  const validBrandKitId = brandKitId && brandKits.some((kit) => (kit.id || kit._id) === brandKitId) ? brandKitId : '';
  const selectedMode = modeOverride ?? (capabilities?.defaultProvider === 'gemini' ? 'gemini' : 'standard');
  const localUnavailable = Boolean(capabilities &&
    (capabilities.ollamaReachable === false || capabilities.engineReachable === false));
  const stageList = selectedMode !== 'standard' ? enhancedStages : standardStages;
  const enhancedFallbacks = run?.mode === 'enhanced'
    ? (run.stages ?? []).filter(({ name, status }) =>
      (name === 'vision' || name === 'rerank') && ['failed', 'unavailable', 'partial'].includes(status))
    : [];
  const gpuStatus = capabilities?.gpu?.status;
  const localDegraded = Boolean(
    capabilities && (
      gpuStatus === 'recovery_required'
      || gpuStatus === 'busy'
      || !capabilities.enhancedAvailable
      || capabilities.capabilities?.vision?.available === false
      || capabilities.capabilities?.rerank?.available === false
    ),
  );
  const provenanceFallback = Boolean(
    run?.provenance?.fallbackUsed
    || (run?.mode === 'enhanced' && run?.provenance?.actualProvider && run.provenance.actualProvider !== run.provenance.requestedProvider),
  );
  const requestedProvider = run?.provenance?.requestedProvider || (run?.mode === 'enhanced' ? (run?.provider || 'enhanced') : 'standard');
  const rawActualProvider = run?.provenance?.actualProvider || '';
  const actualProviderLabel = !run
    ? ''
    : run.mode !== 'enhanced'
      ? (rawActualProvider || 'Unknown (missing execution evidence)')
      : rawActualProvider
        ? rawActualProvider
        : 'Unknown (missing provider evidence)';
  const visionStage = (run?.stages ?? []).find((s) => s.name === 'vision');
  const rerankStage = (run?.stages ?? []).find((s) => s.name === 'rerank');
  const evidenceStatus = !run
    ? null
    : run.mode !== 'enhanced'
      ? (rawActualProvider === 'baseline' ? 'Baseline completion' : 'Unknown execution evidence')
      : !rawActualProvider
        ? 'Unknown provider evidence'
        : rawActualProvider === 'baseline'
          ? 'Baseline completion (enhancement unavailable)'
          : (visionStage?.status === 'completed' && (!rerankStage || rerankStage.status === 'completed' || rerankStage.status === 'skipped'))
            ? 'Enhanced execution confirmed'
            : 'Partial enhancement';
  const fallbackReason = run?.provenance?.fallbackReason
    || enhancedFallbacks.map((s) => `${s.name}: ${s.status}${s.error ? ` (${s.error})` : ''}`).join(' · ')
    || null;
  const runningElapsed = active ? formatElapsed(run?.startedAt || run?.createdAt) : null;

  return (
    <Panel title="Analysis & Generation Config" loading={loading} error={error} retry={retryPoll}>
      {localUnavailable && <p role="status" className="text-xs">
        Local AI requires a compatible ClipForge installation and a connected Ollama service.
        This server cannot reach that service. Installing Ollama on your computer does not connect it to this deployment.
        Choose Standard Analysis or Gemini Cloud, or ask the deployment owner to connect Ollama.
      </p>}
      {gpuStatus === 'recovery_required' && selectedMode !== 'gemini' && (
        <div className="ai-alert-banner" data-tone="warning" role="alert">
          <Icon name="alert" size={16} />
          <div>
            <strong>Shared GPU lock requires guarded recovery</strong>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--muted)' }}>
              Enhanced Local AI cannot acquire the GPU until offline recovery clears the stale lock. Standard deterministic analysis and Gemini Cloud remain usable.
            </p>
          </div>
        </div>
      )}
      {gpuStatus === 'busy' && selectedMode !== 'gemini' && (
        <div className="ai-alert-banner" data-tone="info" role="status">
          <Icon name="clock" size={16} />
          <div>
            <strong>Local GPU is currently busy</strong>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--muted)' }}>
              Enhanced Local AI runs one GPU job at a time. Wait for the active job to finish or switch to Standard Analysis.
            </p>
          </div>
        </div>
      )}
      {run && (
        <div className="mt-2 grid gap-1.5 text-sm" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <strong>{run.status}</strong> ·{' '}
              {(run.mode || 'standard') === 'enhanced'
                ? (run.provider === 'gemini' ? 'Enhanced — Gemini Cloud' : 'Enhanced — Local AI (Ollama)')
                : 'Standard Analysis'}
              {runningElapsed ? ` · ${runningElapsed}` : ''}
            </span>
            {evidenceStatus && (
              <Status value={evidenceStatus === 'Enhanced execution confirmed' ? 'completed' : evidenceStatus === 'Unknown provider evidence' ? 'partial' : evidenceStatus.includes('unavailable') ? 'fallback' : 'ready'} />
            )}
          </div>
          <p className="font-mono text-xs" style={{ color: 'var(--muted)' }}>
            Requested: {requestedProvider} · Actual: {actualProviderLabel}
          </p>
          {evidenceStatus && (
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              {evidenceStatus}
              {savedPrefs ? ` · Target: ${savedPrefs.targetCount ?? 'Auto'} Shorts (${savedPrefs.durationPreset || '30-60'}s)` : ''}
            </p>
          )}
        </div>
      )}
      {active && <p className="mt-1 text-xs" style={{ color: 'var(--muted)' }}>Analysis is in progress. Updates stream automatically.</p>}
      {(enhancedFallbacks.length > 0 || provenanceFallback) && (
        <div className="ai-alert-banner mt-2" data-tone="warning" role="status">
          <Icon name="alert" size={16} />
          <div>
            <strong>
              {rawActualProvider && rawActualProvider !== requestedProvider
                ? `Requested ${requestedProvider} — completed using ${rawActualProvider}`
                : !rawActualProvider
                  ? 'Provider execution evidence missing — enhancement not confirmed'
                  : 'Partial enhancement — baseline preserved where enhancement failed'}
            </strong>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--muted)' }}>
              Deterministic baseline preserved where optional AI enhancement was unavailable.{fallbackReason ? ` ${fallbackReason}` : ' Check technical execution details below for per-stage errors.'}
            </p>
          </div>
        </div>
      )}
      {run && (
        <details className="my-2.5 rounded border p-2.5 text-xs" style={{ borderColor: 'var(--border)', background: 'var(--bg-subtle)' }}>
          <summary className="cursor-pointer font-medium">Technical execution details</summary>
          {run.provenance && (
            <p className="mt-2 font-mono" style={{ color: 'var(--muted)' }}>
              {run.provenance.visionModel && (run.visionSummary?.labeledFrames ?? 0) > 0 ? `Executed Vision: ${run.provenance.visionModel}` : 'Executed Vision: none'}
              {run.provenance.rerankModel && (run.rerankSummary?.completed ?? 0) > 0 ? ` · Executed Rerank: ${run.provenance.rerankModel}` : ' · Executed Rerank: none'}
              {run.provenance.visionCoverage
                ? ` · Coverage: ${run.provenance.visionCoverage.sampledWindows}/${run.provenance.visionCoverage.totalWindows} windows`
                : ''}
            </p>
          )}
          <ul className="mt-2 grid gap-1.5">
            {run.stages.map((stage) => (
              <li key={stage.name}>
                <strong>{labels[stage.name] || stage.name}</strong>
                <Status value={stage.status} />
                {stage.error && <p>{stage.error}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {selectedMode === 'gemini' && (
        <div className="ai-alert-banner mt-2" data-tone={capabilities?.gemini?.status === 'available' ? 'info' : 'warning'}>
          <Icon name={capabilities?.gemini?.status === 'available' ? 'globe' : 'alert'} size={16} />
          <div className="text-xs">
            <p>
              Selected frames and relevant text are sent to Google. API quotas or charges may apply.{' '}
              {capabilityText('Gemini Cloud', capabilities?.gemini
                ? { ...capabilities.gemini, model: capabilities.gemini.model ?? capabilities.gemini.configuredModels?.model ?? null }
                : null)}
              {capabilities?.gemini?.status === 'available'
                ? ' · Live inference depends on upstream API capacity; deterministic fallback applies on provider error.'
                : ''}
            </p>
          </div>
        </div>
      )}
      {selectedMode !== 'gemini' && capabilities && (
        localDegraded ? (
          <div className="my-2 rounded border p-2.5 text-xs" style={{ borderColor: 'var(--border)', background: 'var(--bg-subtle)' }}>
            <strong className="block font-medium">Local model status</strong>
            <div className="mt-1 grid gap-0.5 font-mono" style={{ color: 'var(--muted)' }}>
              <p>{capabilityText('Vision', capabilities.capabilities?.vision)}</p>
              <p>{capabilityText('Rerank', capabilities.capabilities?.rerank)}</p>
              {capabilities.gpu?.status && <p>GPU lock: {capabilities.gpu.status.replaceAll('_', ' ')}</p>}
            </div>
          </div>
        ) : (
          <details className="my-2 text-xs">
            <summary className="cursor-pointer font-medium">Local model status (ready)</summary>
            <div className="mt-1 grid gap-1 font-mono" style={{ color: 'var(--muted)' }}>
              <p>{capabilityText('Vision', capabilities.capabilities?.vision)}</p>
              <p>{capabilityText('Rerank', capabilities.capabilities?.rerank)}</p>
            </div>
          </details>
        )
      )}
      {durationPreset === '60-90' && (
        <p className="mt-2 text-sm" role="note">
          YouTube Shorts supports clips up to 59s; selected 60–90s preference will highlight longer candidates capped at 59s for Shorts compliance.
        </p>
      )}
      {mutation.error && <p role="alert" className="status-error">{mutation.error.message}</p>}
      <form
        className="mt-3 grid gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const formData = new FormData(event.currentTarget);
          const mode = String(formData.get('mode') || selectedMode);
          if (mode === 'enhanced' && localUnavailable) return;
          const stage = String(formData.get('stage') || '');
          const preferences = {
            targetCount: targetCount === 'auto' ? null : Number(targetCount),
            durationPreset,
            contentProfile,
            layout,
            autoCaptions,
            captionPresetId: 'classic-v1',
            brandKitId: validBrandKitId || null,
            applyBrandTemplate: false,
            applyWatermark: Boolean(validBrandKitId),
          };
          saveRememberedPrefs({ mode, targetCount, durationPreset, contentProfile, layout, autoCaptions, brandKitId: validBrandKitId });
          start(buildAnalysisPayload({ mode, stage, preferences }));
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <label>
            Mode{' '}
            <AnimatedSelect
              name="mode"
              value={selectedMode}
              onValueChange={setModeOverride}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              aria-label="Analysis mode"
              options={[
                { value: 'standard', label: 'Standard Analysis (Deterministic)' },
                { value: 'enhanced', label: localUnavailable ? 'Enhanced — Local AI (Ollama unavailable)' : 'Enhanced — Local AI · ' + enhancedModeLabel(capabilities), disabled: localUnavailable },
                { value: 'gemini', label: 'Enhanced — Gemini Cloud' },
              ]}
            />
          </label>
        </div>
        <details className="text-xs">
          <summary className="cursor-pointer font-medium">Advanced stage options</summary>
          <div className="mt-2">
            <label>
              Stages{' '}
              <AnimatedSelect
                name="stage"
                defaultValue=""
                disabled={!ready || active || mutation.isPending || Boolean(error)}
                aria-label="Stages"
                options={[
                  { value: '', label: 'Full analysis' },
                  ...stageList.map((stage) => ({ value: stage, label: labels[stage] })),
                ]}
              />
            </label>
          </div>
        </details>
        <div className="flex flex-wrap items-center gap-2">
          <label>
            Target Shorts{' '}
            <AnimatedSelect
              aria-label="Target Shorts count"
              value={targetCount}
              onValueChange={setTargetCount}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              options={[
                { value: 'auto', label: 'Auto (recommended)' },
                ...[1, 2, 3, 4, 5, 6, 8, 10].map((n) => ({ value: String(n), label: `${n} Shorts` })),
              ]}
            />
          </label>
          <label>
            Duration{' '}
            <AnimatedSelect
              aria-label="Duration preset"
              value={durationPreset}
              onValueChange={setDurationPreset}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              options={[
                { value: '15-30', label: '15–30s (Punchy)' },
                { value: '30-60', label: '30–60s (Standard Shorts, max 59s)' },
                { value: '60-90', label: '60–90s (Longer beats, Shorts cap 59s)' },
              ]}
            />
          </label>
          <label>
            Profile{' '}
            <AnimatedSelect
              aria-label="Content profile"
              value={contentProfile}
              onValueChange={setContentProfile}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              options={[
                { value: 'gaming', label: 'Gaming / Action' },
                { value: 'podcast', label: 'Podcast / Interview' },
                { value: 'general', label: 'General / Story' },
              ]}
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label>
            Default layout{' '}
            <AnimatedSelect
              aria-label="Default layout"
              value={layout}
              onValueChange={setLayout}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              options={[
                { value: 'gameplay_full', label: '9:16 Center Crop' },
                { value: 'blur_fill', label: 'Blur Fill' },
              ]}
            />
          </label>
          <label>
            Brand Kit{' '}
            <AnimatedSelect
              aria-label="Optional Brand Kit"
              value={validBrandKitId || 'none'}
              onValueChange={(v) => setBrandKitId(v === 'none' ? '' : v)}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
              options={[
                { value: 'none', label: 'No Brand Kit' },
                ...brandKits.map((kit) => ({ value: kit.id, label: kit.name })),
              ]}
            />
          </label>
          <label className="flex items-center gap-1 text-sm">
            <input
              type="checkbox"
              checked={autoCaptions}
              onChange={(e) => setAutoCaptions(e.target.checked)}
              disabled={!ready || active || mutation.isPending || Boolean(error)}
            />
            Auto-captions
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="submit"
            variant="primary"
            className="px-2"
            disabled={!ready || active || mutation.isPending || Boolean(error) || (selectedMode === 'enhanced' && localUnavailable)}
          >
            Start analysis
          </Button>
          {run?.canRetry && (
            <Button
              type="button"
              variant="secondary"
              className="px-2"
              disabled={!ready || active || mutation.isPending}
              onClick={() => start({ retryRunId: run.id })}
            >
              Retry failed stage
            </Button>
          )}
        </div>
      </form>
      {!ready && (
        <div className="mt-3 grid gap-1.5 rounded border p-2.5 text-xs" style={{ borderColor: 'var(--border)', background: 'var(--bg-subtle)' }} role="status">
          <strong>Start analysis is paused until ingest finishes</strong>
          <p style={{ color: 'var(--muted)' }}>Analysis requires the generated proxy video and extracted audio.</p>
          {(video || ingestTask) && <IngestChips video={video} task={ingestTask} />}
        </div>
      )}
      {!loading && !run && !mutation.isPending && !error && <p>No analysis run for this video.</p>}
    </Panel>
  );
}
