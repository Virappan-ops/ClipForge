import { metadataLabel } from '../../utils/metadataProvenance.js';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Dialog } from 'radix-ui';
import { toast } from 'sonner';
import { editApi } from '../../services/edits.js';
import { shortsApi } from '../../services/shorts.js';
import { useShortFile } from '../../hooks/useShorts.js';
import { useVideoStream } from '../../hooks/useVideoStream.js';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Input } from '../ui/Input.jsx';
import { Icon } from '../ui/Identity.jsx';
import { Button } from '../ui/Surfaces.jsx';
import { Status } from '../ui/StudioData.jsx';

export function fetchCustomizeEdit(editId, token, signal) {
  return editApi(editId, token, signal).read();
}

export function isCustomizeSaveDisabled({ customizing, conflict, isDraft, editVersion }) {
  return Boolean(customizing || conflict || (isDraft && !editVersion));
}

export default function ShortCustomizeDialog({
  open,
  onOpenChange,
  short,
  token,
  brandKits = [],
  onCustomize,
  customizing,
  onSelectShort,
}) {
  const queryClient = useQueryClient();
  const isDraft = short?.status === 'draft';
  const isReady = short?.status === 'ready';
  const playerRef = useRef(null);

  const editQuery = useQuery({
    refetchOnWindowFocus: false,
    queryKey: ['short-customize-edit', token, short?.editId],
    enabled: Boolean(open && token && short?.editId),
    queryFn: ({ signal }) => fetchCustomizeEdit(short.editId, token, signal),
  });
  const captionsQuery = useQuery({
    queryKey: ['short-customize-captions', token, short?.id],
    enabled: Boolean(open && token && short?.id),
    queryFn: ({ signal }) => shortsApi.captions(token, short.id, signal),
  });

  const readyFile = useShortFile(token, open && isReady ? short.id : null);
  const draftStream = useVideoStream(short?.videoId, token, Boolean(open && !isReady && short?.videoId));

  const edl = editQuery.data?.edl;
  const primaryClip = edl?.tracks?.find((t) => t.type === 'video')?.items?.[0] ?? null;

  const [title, setTitle] = useState(short?.title || '');
  const [description, setDescription] = useState(short?.description || '');
  const [hashtagsText, setHashtagsText] = useState((short?.hashtags || []).join(', '));
  const [start, setStart] = useState(primaryClip?.in ?? short?.sourceStart ?? 0);
  const [end, setEnd] = useState(primaryClip?.out ?? short?.sourceEnd ?? short?.duration ?? 15);
  const [layout, setLayout] = useState(edl?.layout?.preset || short?.layout || 'gameplay_full');
  const [posX, setPosX] = useState(primaryClip?.transform?.x ?? 0);
  const [posY, setPosY] = useState(primaryClip?.transform?.y ?? 0);
  const [scale, setScale] = useState(primaryClip?.transform?.scale ?? 1);
  const [captionsEnabled, setCaptionsEnabled] = useState(Boolean(edl?.captions && edl.captions.enabled !== false));
  const [captionPresetId, setCaptionPresetId] = useState(edl?.captions?.presetId || 'classic-v1');
  const [captionOffset, setCaptionOffset] = useState(edl?.captions?.offset ?? 0);
  const [wordEdits, setWordEdits] = useState(() => new Map());
  const [brandKitId, setBrandKitId] = useState(short?.brandKitId || edl?.watermarkKitId || edl?.brandKitId || '');
  const [applyWatermark, setApplyWatermark] = useState(true);
  const [applyBrandTemplate, setApplyBrandTemplate] = useState(Boolean(edl?.brandKitId));
  const baselineUpdatedAt = useRef(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [conflict, setConflict] = useState(false);
  const [downloadingSrt, setDownloadingSrt] = useState(false);

  // Sync form state once EDL/Short details load
  const hydrationKey = `${short?.id || ''}:${editQuery.data?.version || 0}:${reloadNonce}`;
  const lastHydrated = useRef('');
  useEffect(() => {
    if (!open) {
      lastHydrated.current = '';
      return;
    }
    if (!short || lastHydrated.current === hydrationKey) return;
    if (short.editId && !edl) return;
    lastHydrated.current = hydrationKey;
    baselineUpdatedAt.current = short.updatedAt;
    setConflict(false);
    setTitle(short.title || '');
    setDescription(short.description || '');
    setHashtagsText((short.hashtags || []).join(', '));
    setStart(primaryClip?.in ?? short.sourceStart ?? 0);
    setEnd(primaryClip?.out ?? short.sourceEnd ?? short.duration ?? 15);
    setLayout(edl?.layout?.preset || short.layout || 'gameplay_full');
    setPosX(primaryClip?.transform?.x ?? 0);
    setPosY(primaryClip?.transform?.y ?? 0);
    setScale(primaryClip?.transform?.scale ?? 1);
    setCaptionsEnabled(Boolean(edl?.captions && edl.captions.enabled !== false));
    setCaptionPresetId(edl?.captions?.presetId || 'classic-v1');
    setCaptionOffset(edl?.captions?.offset ?? 0);
    setBrandKitId(short.brandKitId || edl?.watermarkKitId || edl?.brandKitId || '');
    setApplyWatermark(Boolean(edl?.watermarkKitId || !edl?.brandKitId));
    setApplyBrandTemplate(Boolean(edl?.brandKitId));
    setWordEdits(new Map((edl?.captions?.wordOverrides ?? []).map((ov) => [ov.key, ov])));
  }, [open, short, edl, primaryClip, hydrationKey]);

  const reEditVariant = useMutation({
    mutationFn: () => editApi(short.editId, token).reEdit(),
    onSuccess: async (res) => {
      await queryClient.invalidateQueries({ queryKey: ['shorts'] });
      toast.success(res.reused ? 'Opened existing editable variant.' : 'Created new editable variant draft.');
      if (onSelectShort && res.shortId) {
        onSelectShort(res.shortId);
      }
    },
    onError: (err) => toast.error(err?.message || 'Could not create editable variant'),
  });

  const hashtags = useMemo(
    () => hashtagsText.split(/[\s,]+/).map((s) => s.replace(/^#+/, '').trim()).filter(Boolean).slice(0, 15),
    [hashtagsText],
  );

  const previewDuration = Math.max(0, Number(end) - Number(start));
  const multiClip = (edl?.tracks?.find((t) => t.type === 'video')?.items?.length ?? 1) > 1;
  const transcriptAvailable = Boolean(captionsQuery.data?.available);

  async function handleDownloadSrt() {
    if (!short?.id || downloadingSrt) return;
    setDownloadingSrt(true);
    try {
      const srtText = await shortsApi.captionsSrt(token, short.id);
      const blob = new Blob([srtText], { type: 'application/x-subrip;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${short.id}.srt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast.error(err?.message || 'SRT captions unavailable');
    } finally {
      setDownloadingSrt(false);
    }
  }

  function handleSaveError(err) {
    if (err?.code === 'REVISION_CHANGED') setConflict(true);
    toast.error(err?.message || 'Could not save Short customizations');
  }

  function submitCustomize(renderNow) {
    if (!short) return;
    if (!isDraft) {
      onCustomize({
        shortId: short.id,
        expectedUpdatedAt: baselineUpdatedAt.current,
        title: title.trim() || short.title,
        description,
        hashtags,
      }, {
        onSuccess: async () => {
          toast.success('Short metadata updated.');
          await queryClient.invalidateQueries({ queryKey: ['shorts'] });
          setReloadNonce(n => n + 1);
        },
        onError: handleSaveError,
      });
      return;
    }

    const body = {
      shortId: short.id,
      expectedRevision: editQuery.data?.version,
      title: title.trim() || short.title,
      description,
      hashtags,
      ...(!multiClip ? { start: Number(start), end: Number(end) } : {}),
      layout,
      framing: { x: Number(posX), y: Number(posY), scale: Number(scale) },
      captions: captionsEnabled && transcriptAvailable
        ? {
          enabled: true,
          presetId: captionPresetId,
          offset: Number(captionOffset) || 0,
          wordOverrides: [...wordEdits.values()],
        }
        : { enabled: false },
      brandKitId: brandKitId || null,
      applyWatermark: Boolean(brandKitId && applyWatermark),
      applyBrandTemplate: Boolean(brandKitId && applyBrandTemplate),
      render: renderNow,
    };

    onCustomize(body, {
      onSuccess: () => {
        toast.success(renderNow ? 'Saved changes and queued MP4 render.' : 'Draft customizations saved.');
        if (renderNow) onOpenChange(false);
        else void editQuery.refetch();
      },
      onError: handleSaveError,
    });
  }

  if (!short) return null;
  const previewSrc = isReady ? readyFile.url : draftStream.url;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="cf-overlay" />
        <Dialog.Content
          className="cf-dialog"
          style={{ width: 'min(960px, 95vw)', maxHeight: '90vh', overflowY: 'auto' }}
          aria-describedby={undefined}
        >
          <header className="flex items-center justify-between gap-3 border-b pb-3" style={{ borderColor: 'var(--border)' }}>
            <div>
              <Dialog.Title className="text-lg font-semibold">Customize Short · {short.title}</Dialog.Title>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
                <Status value={short.status} />
                <span>{previewDuration.toFixed(1)}s · 9:16</span>
                {short.variantOf && <span>Variant copy</span>}
              </div>
            </div>
            <Dialog.Close aria-label="Close customize modal" className="cf-icon">
              <Icon name="close" />
            </Dialog.Close>
          </header>

          <div className="mt-2 text-xs" aria-label="Metadata origins">
            {['title', 'description', 'hashtags'].map(field => <div key={field}>{field}: {metadataLabel(short.metadataProvenance?.[field])}</div>)}
          </div>
          {isDraft && editQuery.isError && (
            <div role="alert" className="mt-3 text-sm">
              {editQuery.error?.message || 'Could not load current Edit revision.'}
            </div>
          )}
          {conflict && <div role="alert" className="mt-3 text-sm">
            This Short changed in another session. Your input is preserved; saving is paused.
            <Button type="button" variant="secondary" onClick={async () => {
              if (!window.confirm('Discard local customization and reload the saved version?')) return;
              await queryClient.invalidateQueries({ queryKey: ['shorts'] });
              await editQuery.refetch();
              setReloadNonce(n => n + 1);
            }}>Discard local input and reload</Button>
          </div>}
          {!isDraft && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded border p-3 text-sm" style={{ borderColor: 'var(--border)' }} role="status">
              <span>
                {isReady
                  ? 'This rendered Short is immutable so published links and history stay intact. Update metadata below or create a customizable variant draft.'
                  : `This Short is currently ${short.status} and locked from timeline edits.`}
              </span>
              {['ready', 'rejected'].includes(short.status) && short.editId && (
                <Button
                  type="button"
                  variant="primary"
                  className="px-3"
                  disabled={reEditVariant.isPending}
                  onClick={() => reEditVariant.mutate()}
                >
                  {reEditVariant.isPending ? 'Creating variant…' : 'Create Customizable Variant'}
                </Button>
              )}
            </div>
          )}

          <div className="mt-4 grid gap-4 md:grid-cols-[300px_1fr]">
            <div className="grid content-start gap-3">
              <div className="overflow-hidden rounded border bg-black" style={{ borderColor: 'var(--border)' }}>
                {previewSrc ? (
                  <video
                    ref={playerRef}
                    controls
                    src={previewSrc}
                    className="aspect-[9/16] w-full object-contain"
                    onLoadedMetadata={() => {
                      if (!isReady && playerRef.current && Number.isFinite(Number(start))) {
                        playerRef.current.currentTime = Number(start);
                      }
                    }}
                  />
                ) : (
                  <div className="flex aspect-[9/16] items-center justify-center p-4 text-center text-sm text-white/70">
                    {readyFile.error?.message || draftStream.error?.message || 'Loading preview…'}
                  </div>
                )}
              </div>
              {isReady && readyFile.url && (
                <a className="cf-button justify-center" href={readyFile.url} download={`${short.id}.mp4`}>
                  <Icon name="download" /> Download MP4
                </a>
              )}
              <Button
                type="button"
                variant="secondary"
                disabled={!transcriptAvailable || downloadingSrt}
                onClick={handleDownloadSrt}
              >
                <Icon name="download" /> {downloadingSrt ? 'Preparing .srt…' : 'Download Captions (.srt)'}
              </Button>
              {captionsQuery.isSuccess && !transcriptAvailable && (
                <p className="text-xs" role="status">{captionsQuery.data.reason || 'No speech transcript available for this video.'}</p>
              )}
            </div>

            <div className="grid content-start gap-3">
              <label className="grid gap-1 text-sm">
                <span>Title</span>
                <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
              </label>
              <label className="grid gap-1 text-sm">
                <span>Description</span>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={5000}
                  className="w-full rounded border px-2 py-1 text-sm"
                  style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
                />
              </label>
              <label className="grid gap-1 text-sm">
                <span>Hashtags (comma separated)</span>
                <Input value={hashtagsText} onChange={(e) => setHashtagsText(e.target.value)} placeholder="shorts, gaming, gta6" />
              </label>

              <fieldset disabled={!isDraft} className="grid gap-3 rounded border p-3" style={{ borderColor: 'var(--border)' }}>
                <legend className="px-1 text-sm font-medium">Clip, Framing &amp; Branding {isDraft ? '' : '(Create variant to edit)'}</legend>
                {!multiClip ? (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="grid gap-1 text-sm">
                      <span>Start (s)</span>
                      <Input type="number" min="0" step="0.1" value={start} onChange={(e) => setStart(e.target.value)} />
                    </label>
                    <label className="grid gap-1 text-sm">
                      <span>End (s)</span>
                      <Input type="number" min="0.5" step="0.1" value={end} onChange={(e) => setEnd(e.target.value)} />
                    </label>
                  </div>
                ) : (
                  <p className="text-xs">Multi-clip segment timeline preserved from legacy editor.</p>
                )}

                <div className="flex flex-wrap items-center gap-3">
                  <label className="text-sm">
                    Layout{' '}
                    <AnimatedSelect
                      aria-label="Short layout"
                      value={layout}
                      onValueChange={setLayout}
                      disabled={!isDraft}
                      options={[
                        { value: 'gameplay_full', label: '9:16 Center Crop' },
                        { value: 'blur_fill', label: 'Blur Fill' },
                      ]}
                    />
                  </label>
                  <label className="text-sm">
                    Brand Kit{' '}
                    <AnimatedSelect
                      aria-label="Short Brand Kit"
                      value={brandKitId || 'none'}
                      onValueChange={(v) => setBrandKitId(v === 'none' ? '' : v)}
                      disabled={!isDraft}
                      options={[
                        { value: 'none', label: 'No Brand Kit' },
                        ...brandKits.map((k) => ({ value: k.id, label: k.name })),
                      ]}
                    />
                  </label>
                  {brandKitId && (
                    <label className="flex items-center gap-1 text-sm">
                      <input
                        type="checkbox"
                        checked={applyWatermark}
                        onChange={(e) => setApplyWatermark(e.target.checked)}
                        disabled={!isDraft}
                      />
                      Logo watermark
                    </label>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs">
                  <label className="grid gap-1">
                    <span>Zoom ({Number(scale).toFixed(2)}x)</span>
                    <input type="range" min="0.5" max="2.5" step="0.05" value={scale} onChange={(e) => setScale(Number(e.target.value))} />
                  </label>
                  <label className="grid gap-1">
                    <span>Pan X ({posX}px)</span>
                    <input type="range" min="-400" max="400" step="10" value={posX} onChange={(e) => setPosX(Number(e.target.value))} />
                  </label>
                  <label className="grid gap-1">
                    <span>Pan Y ({posY}px)</span>
                    <input type="range" min="-400" max="400" step="10" value={posY} onChange={(e) => setPosY(Number(e.target.value))} />
                  </label>
                </div>

                <div className="grid gap-2 border-t pt-2" style={{ borderColor: 'var(--border)' }}>
                  <div className="flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-1 text-sm">
                      <input
                        type="checkbox"
                        checked={captionsEnabled && transcriptAvailable}
                        disabled={!isDraft || !transcriptAvailable}
                        onChange={(e) => setCaptionsEnabled(e.target.checked)}
                      />
                      Burn auto-captions
                    </label>
                    <label className="text-sm">
                      Style{' '}
                      <AnimatedSelect
                        aria-label="Caption style"
                        value={captionPresetId}
                        onValueChange={setCaptionPresetId}
                        disabled={!isDraft || !captionsEnabled || !transcriptAvailable}
                        options={[
                          { value: 'classic-v1', label: 'Classic' },
                          { value: 'bold-v1', label: 'Bold' },
                        ]}
                      />
                    </label>
                    <label className="text-sm">
                      Offset (s){' '}
                      <Input
                        type="number"
                        step="0.05"
                        value={captionOffset}
                        onChange={(e) => setCaptionOffset(e.target.value)}
                        style={{ width: '80px' }}
                        disabled={!isDraft || !captionsEnabled || !transcriptAvailable}
                      />
                    </label>
                  </div>
                  {transcriptAvailable && captionsEnabled && (captionsQuery.data?.words?.length ?? 0) > 0 && (
                    <details>
                      <summary className="cursor-pointer text-xs font-medium">
                        Review &amp; fix caption words ({captionsQuery.data.words.length} in clip)
                      </summary>
                      <div className="mt-2 flex max-h-40 flex-wrap gap-1 overflow-y-auto">
                        {captionsQuery.data.words.slice(0, 80).map((word) => {
                          const current = wordEdits.get(word.key) ?? word;
                          return (
                            <input
                              key={word.key}
                              type="text"
                              aria-label={`Word at ${word.s.toFixed(2)}s`}
                              value={current.w}
                              onChange={(e) => {
                                const next = new Map(wordEdits);
                                next.set(word.key, { key: word.key, w: e.target.value, s: word.s, e: word.e });
                                setWordEdits(next);
                              }}
                              className="rounded border px-1.5 py-0.5 text-xs"
                              style={{ width: `${Math.max(4, current.w.length + 2)}ch`, borderColor: 'var(--border)' }}
                            />
                          );
                        })}
                      </div>
                    </details>
                  )}
                </div>
              </fieldset>

              <div className="flex flex-wrap justify-end gap-2 pt-2">
                <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>Close</Button>
                <Button type="button" variant="secondary" disabled={isCustomizeSaveDisabled({ customizing, conflict, isDraft, editVersion: editQuery.data?.version })} onClick={() => submitCustomize(false)}>
                  {customizing ? 'Saving…' : (isDraft ? 'Save Draft' : 'Save Metadata')}
                </Button>
                {isDraft && (
                  <Button type="button" variant="primary" disabled={isCustomizeSaveDisabled({ customizing, conflict, isDraft, editVersion: editQuery.data?.version })} onClick={() => submitCustomize(true)}>
                    {customizing ? 'Queuing…' : 'Save & Render MP4'}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
