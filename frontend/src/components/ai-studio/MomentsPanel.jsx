import { useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { toast } from 'sonner';
import {
  findOverlappingMomentIds,
  selectRecommendedMomentIds,
  sortMomentsList,
} from '../../hooks/useAiStudio.js';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Input } from '../ui/Input.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { Confirm } from '../ui/Controls.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Status } from '../ui/StudioData.jsx';
import Panel from './Panel.jsx';

const metric = (value) => (Number.isFinite(value) ? value.toFixed(2) : 'Unavailable');

function newKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `batch-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function enrichmentLabel(moment) {
  const hasVision = Number.isFinite(moment.confidence) && Boolean(moment.category) && moment.category !== 'none';
  const hasRerank = moment.rerankStatus === 'completed';
  if (hasVision && hasRerank) return 'Live Vision + Rerank';
  if (hasVision) return 'Live Vision';
  if (hasRerank) return 'Live Rerank';
  return 'Deterministic baseline';
}

export default function MomentsPanel({
  videoId,
  analysisRun,
  moments,
  seek,
  canSeek,
  time,
  mutation,
  change,
  create,
  stageReasons,
  loading,
  error,
  retry,
  waiting,
  brandKits = [],
  batches = [],
  generateShorts,
  retryBatch,
}) {
  const defaultPrefs = analysisRun?.preferences || {};
  const [sortBy, setSortBy] = useState('score');
  const [selectedIds, setSelectedIds] = useState([]);
  const [layout, setLayout] = useState(defaultPrefs.layout || 'gameplay_full');
  const [autoCaptions, setAutoCaptions] = useState(defaultPrefs.autoCaptions ?? true);
  const [captionPresetId, setCaptionPresetId] = useState(defaultPrefs.captionPresetId || 'classic-v1');
  const [brandKitId, setBrandKitId] = useState(defaultPrefs.brandKitId || '');
  const [autoRender, setAutoRender] = useState(true);
  const [confirmOverTarget, setConfirmOverTarget] = useState(false);
  const idempotencyRef = useRef({ signature: '', key: newKey() });

  const sortedMoments = useMemo(() => sortMomentsList(moments, sortBy), [moments, sortBy]);
  const eligibleIds = useMemo(
    () => sortedMoments.filter((m) => m.state !== 'rejected' && (m.end - m.start) >= 15 && (m.end - m.start) <= 59).map((m) => m._id),
    [sortedMoments],
  );
  const overlapIds = useMemo(
    () => findOverlappingMomentIds(sortedMoments, selectedIds),
    [sortedMoments, selectedIds],
  );

  const selectionSignature = JSON.stringify({
    runId: analysisRun?.id || '',
    selectedIds: [...selectedIds].sort(),
    layout,
    autoCaptions,
    captionPresetId,
    brandKitId,
    autoRender,
  });

  function resolveIdempotencyKey() {
    if (idempotencyRef.current.signature !== selectionSignature) {
      idempotencyRef.current = { signature: selectionSignature, key: newKey() };
    }
    return idempotencyRef.current.key;
  }

  function toggleId(id) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function handleGenerateBatch(overrideMomentIds = selectedIds, reuseKey = null) {
    if (!analysisRun?.id || !overrideMomentIds.length || generateShorts?.isPending) return;
    const key = reuseKey || resolveIdempotencyKey();
    generateShorts.mutate(
      {
        runId: analysisRun.id,
        idempotencyKey: key,
        momentIds: overrideMomentIds.slice(0, 12),
        preferences: {
          layout,
          autoCaptions,
          captionPresetId,
          brandKitId: brandKitId || null,
          applyBrandTemplate: false,
          applyWatermark: Boolean(brandKitId),
          autoRender,
        },
      },
      {
        onSuccess: ({ batch }) => {
          const accepted = (batch?.summary?.accepted ?? 0) + (batch?.summary?.reused ?? 0);
          const failed = batch?.summary?.failed ?? 0;
          if (failed > 0) {
            toast.warning(`Generated ${accepted} Shorts; ${failed} could not be queued.`);
          } else {
            toast.success(`Queued ${accepted} Short${accepted === 1 ? '' : 's'} for rendering.`);
            idempotencyRef.current = { signature: '', key: newKey() };
          }
        },
        onError: (err) => {
          toast.error(err?.message || 'Could not generate selected Shorts');
        },
      },
    );
  }

  const latestBatch = batches[0] || null;
  const targetHint = defaultPrefs.targetCount;
  const overTarget = Number.isInteger(targetHint) && selectedIds.length > targetHint;
  const insufficientForTarget = Number.isInteger(targetHint) && eligibleIds.length > 0 && eligibleIds.length < targetHint;

  return (
    <Panel
      title="Moments & Shorts Generation"
      error={error}
      retry={retry}
      loading={loading}
      empty={moments.length === 0
        ? (waiting
          ? 'Waiting for highlight scoring.'
          : 'No eligible Moments. Automatic clips require at least 15 seconds of footage with valid highlight candidates.')
        : null}
    >
      {mutation.error && <p role="alert" className="status-error">{mutation.error.message}</p>}
      {create.error && <p role="alert" className="status-error">{create.error.message}</p>}
      {generateShorts?.error && <p role="alert" className="status-error">{generateShorts.error.message}</p>}

      {insufficientForTarget && (
        <p role="status" className="mt-2 text-sm">
          Requested {targetHint} Shorts, but only {eligibleIds.length} distinct 15–59s highlight candidates passed quality checks without duplicating footage.
        </p>
      )}

      {moments.length > 0 && (
        <div className="moment-toolbar mt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                onClick={() => {
                  const recommended = selectRecommendedMomentIds(sortedMoments, { targetCount: targetHint });
                  setSelectedIds(recommended);
                  if (recommended.length === 0 && eligibleIds.length > 0) {
                    toast.info('All distinct highlights already have Shorts. Select any card manually if you want an alternative.');
                  }
                }}
              >
                Select recommended
              </Button>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setSelectedIds(eligibleIds.slice(0, 12))}
              >
                Select all eligible ({Math.min(12, eligibleIds.length)})
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={selectedIds.length === 0}
                onClick={() => setSelectedIds([])}
              >
                Clear ({selectedIds.length})
              </Button>
              <span className="font-mono text-xs" style={{ color: overTarget ? 'var(--warning)' : 'var(--muted)' }}>
                Target: {Number.isInteger(targetHint) ? targetHint : 'Auto'} · Selected: {selectedIds.length}
              </span>
            </div>
            <label className="text-sm">
              Sort{' '}
              <AnimatedSelect
                aria-label="Sort highlights"
                value={sortBy}
                onValueChange={setSortBy}
                options={[
                  { value: 'score', label: 'Highest score' },
                  { value: 'timeline', label: 'Source timeline order' },
                ]}
              />
            </label>
          </div>

          {overTarget && (
            <div className="ai-alert-banner mb-0" data-tone="warning" role="status">
              <Icon name="alert" size={16} />
              <span>You selected <strong>{selectedIds.length}</strong> highlights, which exceeds your configured target of <strong>{targetHint}</strong> Shorts.</span>
            </div>
          )}

          {overlapIds.size > 0 && (
            <div className="ai-alert-banner mb-0" data-tone="warning" role="status">
              <Icon name="alert" size={16} />
              <span>Notice: {overlapIds.size} selected highlights share overlapping source timestamps. Review or deselect duplicates if you do not want overlapping cuts.</span>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <label className="text-sm">
              Layout{' '}
              <AnimatedSelect
                aria-label="Batch layout"
                value={layout}
                onValueChange={setLayout}
                options={[
                  { value: 'gameplay_full', label: '9:16 Center Crop' },
                  { value: 'blur_fill', label: 'Blur Fill' },
                ]}
              />
            </label>
            <label className="text-sm">
              Captions{' '}
              <AnimatedSelect
                aria-label="Caption preset"
                value={autoCaptions ? captionPresetId : 'off'}
                onValueChange={(v) => {
                  if (v === 'off') setAutoCaptions(false);
                  else {
                    setAutoCaptions(true);
                    setCaptionPresetId(v);
                  }
                }}
                options={[
                  { value: 'classic-v1', label: 'Auto · Classic' },
                  { value: 'bold-v1', label: 'Auto · Bold' },
                  { value: 'off', label: 'Captions off' },
                ]}
              />
            </label>
            <label className="text-sm">
              Brand Kit{' '}
              <AnimatedSelect
                aria-label="Batch Brand Kit"
                value={brandKitId || 'none'}
                onValueChange={(v) => setBrandKitId(v === 'none' ? '' : v)}
                options={[
                  { value: 'none', label: 'None' },
                  ...brandKits.map((k) => ({ value: k.id, label: k.name })),
                ]}
              />
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" checked={autoRender} onChange={(e) => setAutoRender(e.target.checked)} />
              Queue MP4 render immediately
            </label>
            <Button
              type="button"
              variant="primary"
              disabled={!analysisRun?.id || selectedIds.length === 0 || Boolean(generateShorts?.isPending)}
              onClick={() => {
                if (overTarget) setConfirmOverTarget(true);
                else handleGenerateBatch();
              }}
            >
              {generateShorts?.isPending
                ? 'Generating Shorts…'
                : `Generate Selected Shorts (${selectedIds.length})`}
            </Button>
          </div>
        </div>
      )}

      {latestBatch && (
        <div className="mt-3 rounded border p-3" style={{ borderColor: 'var(--border)' }} role="status">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <strong>Latest Shorts Batch</strong> · {latestBatch.summary.ready}/{latestBatch.summary.total} ready
              {(latestBatch.summary.queued ?? 0) > 0 ? ` · ${latestBatch.summary.queued} queued` : ''}
              {(latestBatch.summary.rendering ?? 0) > 0 ? ` · ${latestBatch.summary.rendering} rendering` : ''}
              {(latestBatch.summary.active ?? 0) > 0 && latestBatch.summary.queued === undefined ? ` · ${latestBatch.summary.active} processing` : ''}
              {latestBatch.summary.failed > 0 ? ` · ${latestBatch.summary.failed} failed` : ''}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {(latestBatch.canRetryFailed || latestBatch.summary.failed > 0 || ['partial', 'failed'].includes(latestBatch.status)) && (
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2"
                  disabled={Boolean(generateShorts?.isPending || retryBatch?.isPending)}
                  onClick={() => {
                    if (retryBatch) {
                      retryBatch.mutate(
                        { runId: analysisRun.id, batchId: latestBatch.id },
                        {
                          onSuccess: () => toast.success('Retried failed Shorts in batch.'),
                          onError: (err) => toast.error(err?.message || 'Could not retry failed Shorts'),
                        },
                      );
                    } else {
                      handleGenerateBatch(
                        latestBatch.items.map((item) => item.momentId),
                        latestBatch.idempotencyKey,
                      );
                    }
                  }}
                >
                  {retryBatch?.isPending ? 'Retrying…' : 'Retry failed Shorts'}
                </Button>
              )}
              <Link
                to={`/shorts?videoId=${encodeURIComponent(videoId || latestBatch.videoId)}&batchId=${encodeURIComponent(latestBatch.id)}`}
                className="font-medium underline"
              >
                Open Generated Shorts
              </Link>
            </div>
          </div>
          {latestBatch.captionNote && (
            <p className="mt-1 text-sm">{latestBatch.captionNote} (Shorts generated cleanly without burned captions).</p>
          )}
          <ul className="mt-2 grid gap-1 text-sm">
            {latestBatch.items.map((item) => (
              <li key={item.momentId} className="flex flex-wrap items-center gap-2">
                <span>{item.title || `Moment ${item.momentId.slice(-6)}`}</span>
                <Status value={item.status || item.state} />
                {item.stageLabel && <span>{item.stageLabel}</span>}
                {item.error && <span className="status-error">{item.error}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ul className="mt-3 grid gap-3">
        {sortedMoments.map((moment) => {
          const checked = selectedIds.includes(moment._id);
          const isOverlapping = overlapIds.has(moment._id);
          const existingShort = moment.existingShort || null;
          const overlappingShorts = Array.isArray(moment.overlappingShorts) ? moment.overlappingShorts : [];
          const primaryOverlap = overlappingShorts[0] || null;
          const headline = moment.suggestedTitle || (moment.category === 'none' ? 'Highlight' : moment.category.replaceAll('_', ' '));
          return (
            <li key={moment._id} className="moment-card" data-active={time >= moment.start && time < moment.end} data-existing={Boolean(existingShort)}>
              <div className="flex flex-wrap items-start justify-between gap-2">
                <label className="flex items-center gap-2 font-medium">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={moment.state === 'rejected'}
                    onChange={() => toggleId(moment._id)}
                  />
                  <span>{headline}</span>
                </label>
                <Button type="button" variant="secondary" disabled={!canSeek} onClick={() => seek(moment.start)}>
                  Preview · {moment.start.toFixed(1)}–{moment.end.toFixed(1)}s
                </Button>
              </div>
              <p className="mt-1 moment-score">
                {(moment.end - moment.start).toFixed(1)}s
                {moment.category && moment.category !== 'none' ? ` · ${moment.category.replaceAll('_', ' ')}` : ''}
                {' · '}Rank score {metric(moment.score)} · {moment.state}
              </p>
              <div className="my-1 flex flex-wrap gap-1.5">
                {moment.designation && <span className="studio-status" data-tone="neutral">{moment.designation}</span>}
                <span className="studio-status" data-tone={enrichmentLabel(moment).startsWith('Live') ? 'success' : 'neutral'}>{enrichmentLabel(moment)}</span>
                {moment.confidenceLabel && <span className="studio-status" data-tone="neutral">{moment.confidenceLabel}</span>}
                {existingShort && (
                  <span className="studio-status" data-tone="neutral">
                    Already generated ({existingShort.status}) ·{' '}
                    <Link to={`/shorts?shortId=${encodeURIComponent(existingShort.id)}`} className="underline">
                      View Short
                    </Link>
                  </span>
                )}
                {!existingShort && primaryOverlap && (
                  <span className="studio-status" data-tone="warning">
                    Existing Short available ({primaryOverlap.title}) ·{' '}
                    <Link to={`/shorts?shortId=${encodeURIComponent(primaryOverlap.id)}`} className="underline">
                      Open
                    </Link>
                  </span>
                )}
                {isOverlapping && <span className="studio-status" data-tone="warning">Overlaps another selection</span>}
              </div>
              <details>
                <summary>Technical signals &amp; scores</summary>
                <p>Vision confidence: {metric(moment.confidence)} · Rerank: {moment.rerankStatus || 'unavailable'}</p>
                {stageReasons.map(({ name, status, error: reason }) => (
                  <p key={name}>{name === 'vision' ? 'Vision' : 'Rerank'} {status}{reason ? ` · ${reason}` : ''}</p>
                ))}
                {Object.entries(moment.subScores ?? {}).map(([label, value]) => <p key={label}>{label}: {metric(value)}</p>)}
                {Object.entries(moment.signals ?? {}).map(([label, value]) => <p key={label}>{label}: {metric(value)}</p>)}
              </details>
              <ul className="ml-4 list-disc">
                {moment.reasons.map((reason, index) => <li key={index}>{reason}</li>)}
              </ul>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2"
                  disabled={mutation.isPending || moment.state === 'confirmed'}
                  onClick={() => change({ id: moment._id, state: 'confirmed' })}
                >
                  Confirm
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  className="px-2"
                  disabled={mutation.isPending || moment.state === 'rejected'}
                  onClick={() => {
                    setSelectedIds((prev) => prev.filter((item) => item !== moment._id));
                    change({ id: moment._id, state: 'rejected' });
                  }}
                >
                  Reject
                </Button>
              </div>
              <details>
                <summary>Adjust boundaries</summary>
                <form
                  key={moment.start + '-' + moment.end}
                  className="boundary-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    change({ id: moment._id, start: Number(f.get('start')), end: Number(f.get('end')) });
                  }}
                >
                  {['start', 'end'].map((field) => (
                    <label key={field}>
                      {field} (seconds)
                      <Input name={field} type="number" min="0" step="any" required defaultValue={moment[field]} />
                    </label>
                  ))}
                  <Button type="submit" variant="secondary" disabled={mutation.isPending}>Save bounds</Button>
                </form>
              </details>
            </li>
          );
        })}
      </ul>
      <Confirm
        open={confirmOverTarget}
        onOpenChange={setConfirmOverTarget}
        title={`Generate ${selectedIds.length} Shorts?`}
        description={`You configured a target of ${targetHint} Shorts, but ${selectedIds.length} highlights are currently selected. Continue queuing all ${selectedIds.length}?`}
        action={`Queue ${selectedIds.length} Shorts`}
        onConfirm={() => {
          setConfirmOverTarget(false);
          handleGenerateBatch();
        }}
      />
    </Panel>
  );
}
