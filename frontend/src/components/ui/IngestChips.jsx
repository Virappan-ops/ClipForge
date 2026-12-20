import { Status } from './StudioData.jsx';

const STEP_META = [
  { key: 'probe', label: 'Probe' },
  { key: 'thumbnail', label: 'Thumb' },
  { key: 'proxy', label: 'Proxy' },
  { key: 'audio', label: 'Audio' },
];

export function deriveIngestSteps(video, task = null) {
  const ready = Boolean(video?.proxyPath && video?.audioPath && video?.status !== 'deleting');
  const stageLabel = String(task?.stageLabel || '').toLowerCase();
  const status = video?.status;
  return STEP_META.map(({ key, label }) => {
    if (ready) return { key, label, state: 'completed' };
    if (key === 'probe' && (video?.meta?.duration || video?.thumbPath || video?.thumbnailPath || video?.proxyPath || video?.audioPath)) {
      return { key, label, state: 'completed' };
    }
    if (key === 'thumbnail' && (video?.thumbPath || video?.thumbnailPath)) return { key, label, state: 'completed' };
    if (key === 'proxy' && video?.proxyPath) return { key, label, state: 'completed' };
    if (key === 'audio' && video?.audioPath) return { key, label, state: 'completed' };
    if (status === 'failed' || status === 'needs_review') {
      if (stageLabel.includes(key)) return { key, label, state: 'failed' };
    }
    if (task?.stage === 'running' && stageLabel.includes(key)) {
      return { key, label, state: 'running' };
    }
    if (task?.stage === 'queued' && stageLabel.includes(key)) {
      return { key, label, state: 'processing' };
    }
    return { key, label, state: 'pending' };
  });
}

export function formatElapsed(since) {
  if (!since) return null;
  const startMs = new Date(since).getTime();
  if (!Number.isFinite(startMs)) return null;
  const seconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (seconds < 60) return `${seconds}s elapsed`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s elapsed`;
}

export function IngestChips({ video, task = null }) {
  const steps = deriveIngestSteps(video, task);
  const ready = Boolean(video?.proxyPath && video?.audioPath && video?.status !== 'deleting');
  if (ready) {
    return <Status value="media_ready" />;
  }
  const activeStep = steps.find((s) => s.state === 'running' || s.state === 'processing' || s.state === 'failed');
  return (
    <div className="grid gap-1">
      <div className="dash-ingest-chips" role="group" aria-label="Ingest pipeline steps">
        {steps.map((step) => (
          <span key={step.key} className="ingest-chip" data-state={step.state}>
            {step.label}
          </span>
        ))}
      </div>
      {(task?.stageLabel || task?.waitingReason || task?.error || activeStep) && (
        <small>
          {[
            task?.stageLabel || (video?.status ? video.status.replaceAll('_', ' ') : 'Processing'),
            task?.error || task?.waitingReason || null,
          ].filter(Boolean).join(' · ')}
        </small>
      )}
    </div>
  );
}
