import { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useSession } from '../../services/session.js';
import { useClipMedia } from '../../hooks/useTimelineMedia.js';
import { MAX_TRACK_VOLUME } from '../../../../shared/edl/audio.mjs';
import {
  MIN_TRANSITION_DURATION,
  TRANSITION_PRESET_MAP,
  isBoundaryCutTransition,
  maxSafeBoundaryDuration,
  quantizeTransitionDuration,
} from '../../../../shared/edl/transitions.mjs';
import { EFFECT_PRESET_MAP } from '../../../../shared/edl/effects.mjs';
import {
  addAudioTrack,
  addEffectItem,
  addEffectTrack,
  addVideoAssetClip,
  clamp,
  dragClip,
  editTimeline,
  needsRenderWarning,
  pixelsToSeconds,
  removeAudioTrack,
  removeEffectTrack,
  rulerTicks,
  setClipTransition,
  snapTargets,
  snapTime,
  updateTrackAudio,
  wantsShortcut,
} from './timeline.js';
import { assetMediaRef, drawWaveformCanvas, MAX_CANVAS_WIDTH_PX, visibleClipWindow } from './timelineMedia.js';
import './Timeline.css';

function ClipMediaOverlay({ item, edl, trackType, viewport, zoom, token, userId, isDragging }) {
  const canvasRef = useRef(null);
  const media = assetMediaRef(edl, item);
  const mediaId = media?.id || '';
  const resourceType = media?.resourceType || 'video';
  const showFilmstrip = trackType === 'video';
  const showWaveform = trackType === 'audio' || !item.audioDetached;
  const asset = edl.assets?.find((a) => a.id === item.assetId);
  const win = useMemo(() => {
    if (!mediaId || !viewport) return null;
    const overscanSec = pixelsToSeconds(180, zoom);
    return visibleClipWindow(item, Math.max(0, viewport.startSec - overscanSec), viewport.endSec + overscanSec);
  }, [item, mediaId, viewport, zoom]);

  const { strip, wave } = useClipMedia({
    token: isDragging ? '' : token,
    userId,
    videoId: mediaId,
    resourceType,
    includeFilmstrip: showFilmstrip,
    assetDuration: asset?.duration,
    visStart: win?.visStart ?? 0,
    visEnd: win?.visEnd ?? 0,
    srcStart: win?.srcStart ?? 0,
    srcEnd: win?.srcEnd ?? 0,
    zoom,
  });

  const leftPx = win ? win.offsetInClipSec * zoom : 0;
  const widthPx = win ? Math.min(MAX_CANVAS_WIDTH_PX, Math.max(1, win.visDurationSec * zoom)) : 0;

  useEffect(() => {
    if (!canvasRef.current || !win || !showWaveform) return;
    const color = getComputedStyle(canvasRef.current).color;
    drawWaveformCanvas(canvasRef.current, wave, widthPx, trackType === 'audio' ? 28 : 20, color);
  }, [wave, widthPx, win, showWaveform, trackType]);

  if (!mediaId || !win) return null;

  return (
    <span className="timeline-clip-media" style={{ left: leftPx, width: widthPx }} aria-hidden="true">
      {showFilmstrip && strip?.frames?.length > 0 && (
        <span className="timeline-filmstrip">
          {strip.frames.map((frame) => (
            <img key={frame.t} src={frame.dataUrl} alt="" draggable={false} />
          ))}
        </span>
      )}
      {showWaveform && <canvas ref={canvasRef} className="timeline-waveform" />}
    </span>
  );
}

export default function Timeline({ edl, onChange, store, markers = [], sceneCuts = [] }) {
  const ui = useStore(store);
  const token = useSession((s) => s.token);
  const userId = useSession((s) => s.user?.id);
  const gesture = useRef(null);
  const scroller = useRef(null);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState('');
  const [scrollWindow, setScrollWindow] = useState({ scrollLeft: 0, clientWidth: 960 });
  const [dragging, setDragging] = useState(false);
  const [dropTrackId, setDropTrackId] = useState(null);
  const visible = draft ?? edl;
  const txDragRef = useRef(null);
  const [retainedExtent, setExtent] = useState(edl.duration);
  const [insertion, setInsertion] = useState(null);
  const extent = Math.max(retainedExtent, visible.duration, ...edl.assets.map(asset => asset.duration)) + 10;
  const audioTrackCount = visible.tracks.filter(t => t.type === 'audio').length;

  function detectTrackTarget(clientY, originTrackId, trackType) {
    if (!scroller.current) return originTrackId;
    const lanes = scroller.current.querySelectorAll(`.timeline-track[data-track-type="${trackType}"]`);
    for (const lane of lanes) {
      const rect = lane.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        return lane.dataset.trackId;
      }
    }
    return originTrackId;
  }

  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    let timer;
    const sync = () => setScrollWindow({ scrollLeft: el.scrollLeft, clientWidth: el.clientWidth || 960 });
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(sync, 120);
    };
    sync();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      clearTimeout(timer);
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [ui.zoom]);

  const viewport = useMemo(() => ({
    startSec: pixelsToSeconds(scrollWindow.scrollLeft, ui.zoom),
    endSec: pixelsToSeconds(scrollWindow.scrollLeft + scrollWindow.clientWidth, ui.zoom),
  }), [scrollWindow, ui.zoom]);

  function action(type) {
    if (gesture.current) return;
    const result = editTimeline(edl, { type, id: ui.selectedId, time: ui.playhead,
      rightId: type === 'split' ? crypto.randomUUID() : undefined });
    setMessage(result.error ?? '');
    if (result.edl) {
      onChange(result.edl);
      if (type === 'delete') ui.select(null);
    }
  }

  function keyDown(event) {
    if (!wantsShortcut(event.target) || event.ctrlKey || event.metaKey || event.altKey || gesture.current) return;
    switch (event.key.toLowerCase()) {
      case 'delete': action('delete'); break;
      case 's': action('split'); break;
      case '+': case '=': ui.changeZoom(2); break;
      case '-': ui.changeZoom(0.5); break;
      default: return;
    }
    event.preventDefault();
  }

  function begin(event, item, track) {
    if (gesture.current || event.button !== 0 || !event.isPrimary) return;
    const node = event.currentTarget;
    const type = event.target.dataset.edge ?? 'move';
    node.focus();
    node.setPointerCapture(event.pointerId);
    gesture.current = { item, trackId: track.id, trackType: track.type, type, pointer: event.pointerId, x: event.clientX,
      scroll: scroller.current.scrollLeft, base: edl, zoom: ui.zoom,
      targets: ui.snapping ? snapTargets(edl, item.id, ui.playhead, markers, sceneCuts) : [] };
    setDragging(true);
    ui.select(item.id);
    setMessage('');
  }

  function proposal(event, drag) {
    const { type, item, zoom, targets, trackId, trackType } = drag;
    const dx = event.clientX - drag.x + scroller.current.scrollLeft - drag.scroll;
    const targetTrackId = type === 'move' && (trackType === 'audio' || trackType === 'effect')
      ? detectTrackTarget(event.clientY, trackId, trackType)
      : trackId;
    const movedTrack = targetTrackId !== trackId;
    if (!dx && !movedTrack) return {};
    const origin = type === 'right' ? item.start + item.duration : item.start;
    const pointerTime = (event.clientX - scroller.current.getBoundingClientRect().left + scroller.current.scrollLeft) / zoom;
    const change = time => type === 'move'
      ? dragClip(drag.base, item.id, time, pointerTime, targetTrackId)
      : editTimeline(drag.base, { type, id: item.id, time });
    const time = snapTime(origin + pixelsToSeconds(dx, zoom), type === 'move' ? [0, item.duration] : [0],
      targets, zoom, value => Boolean(change(value).edl));
    return { ...change(time), targetTrackId };
  }

  function finish(event, commit) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    gesture.current = null;
    setDragging(false);
    setDraft(null);
    setDropTrackId(null);
    setInsertion(null);
    setMessage('');
    if (commit && edl === drag.base) {
      const result = proposal(event, drag);
      if (result.edl) {
        setExtent(previous => Math.max(previous, edl.duration, result.edl.duration));
        onChange(result.edl);
      }
      if (result.error) setMessage(result.error);
    }
  }

  function applyTrackAction(res) {
    setMessage(res.error ?? '');
    if (res.edl) onChange(res.edl);
  }

  return <section className="timeline" aria-label="Timeline editor" tabIndex={0} onKeyDown={keyDown}>
    <div className="timeline-tools">
      <button onClick={() => ui.changeZoom(0.5)} aria-label="Zoom out">−</button>
      <button onClick={() => ui.changeZoom(2)} aria-label="Zoom in">+</button>
      <span>{ui.zoom} px/s</span>
      <button aria-pressed={ui.snapping} onClick={ui.toggleSnapping}>Snap {ui.snapping ? 'on' : 'off'}</button>
      <span>Ripple off</span>
      <button disabled={!ui.selectedId} onClick={() => action('split')}>Split at playhead (S)</button>
      <button disabled={!ui.selectedId} onClick={() => action('delete')}>Delete</button>
      <button type="button" onClick={() => applyTrackAction(addAudioTrack(edl))}>+ Audio track</button>
      <button type="button" onClick={() => applyTrackAction(addEffectTrack(edl))}>+ Effect track</button>
      <output>Playhead {ui.playhead.toFixed(2)} s</output>
    </div>
    {visible.duration === 0 ? <p>Timeline is empty. Undo to restore a clip. Export is unavailable.</p> :
      needsRenderWarning(visible) && <p>Editable in timeline. Not yet renderable.</p>}
    <div className="timeline-scroll" ref={scroller}>
      <div className="timeline-canvas" style={{ width: extent * ui.zoom }}>
        <div className="timeline-ruler" role="slider" aria-label="Playhead in seconds" tabIndex={0}
          aria-valuemin={0} aria-valuemax={extent} aria-valuenow={ui.playhead}
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            ui.seek(clamp(ui.playhead + (event.key === 'ArrowLeft' ? -1 : 1) / visible.fps, 0, extent));
            event.preventDefault();
          }}
          onPointerDown={event => ui.seek(clamp(pixelsToSeconds(event.clientX - event.currentTarget.getBoundingClientRect().left, ui.zoom), 0, extent))}>
          {rulerTicks(extent, ui.zoom, viewport.startSec, viewport.endSec).map(time => <span key={time} style={{ left: time * ui.zoom }}>{time}s</span>)}
        </div>
        {visible.tracks.map(track => {
          const trackItems = draft
            ? (edl.tracks.find(t => t.id === track.id)?.items ?? [])
                .map(original => track.items.find(clip => clip.id === original.id))
                .filter(Boolean)
            : track.items;
          return <div
            className="timeline-track"
            key={track.id}
            data-track-id={track.id}
            data-track-type={track.type}
            data-drop-target={dropTrackId === track.id ? 'true' : undefined}
            aria-label={(track.name || track.type) + ' track'}
            onDragOver={(track.type === 'video' || track.type === 'effect') ? (e) => {
              const wantsVideo = track.type === 'video' && e.dataTransfer?.types?.includes('application/x-clipforge-video');
              const wantsFx = track.type === 'effect' && e.dataTransfer?.types?.includes('application/x-clipforge-effect');
              if (wantsVideo || wantsFx) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
                setDropTrackId(track.id);
              }
            } : undefined}
            onDragLeave={(track.type === 'video' || track.type === 'effect') ? () => setDropTrackId(cur => cur === track.id ? null : cur) : undefined}
            onDrop={(track.type === 'video' || track.type === 'effect') ? (e) => {
              setDropTrackId(null);
              const rect = scroller.current?.getBoundingClientRect();
              const scrollLeft = scroller.current?.scrollLeft ?? 0;
              const dropSec = rect ? Math.max(0, pixelsToSeconds(e.clientX - rect.left + scrollLeft, ui.zoom)) : ui.playhead;
              if (track.type === 'video') {
                const raw = e.dataTransfer?.getData('application/x-clipforge-video');
                if (!raw) return;
                e.preventDefault();
                let videoDoc;
                try { videoDoc = JSON.parse(raw); } catch { return; }
                const res = addVideoAssetClip(edl, videoDoc, { start: dropSec });
                setMessage(res.error ?? '');
                if (res.edl) {
                  onChange(res.edl);
                  ui.select(res.clip.id);
                }
                return;
              }
              const fxType = e.dataTransfer?.getData('application/x-clipforge-effect');
              if (!fxType) return;
              e.preventDefault();
              const res = addEffectItem(edl, fxType, { start: dropSec, trackId: track.id });
              setMessage(res.error ?? '');
              if (res.edl) {
                onChange(res.edl);
                ui.select(res.item.id);
              }
            } : undefined}
          >
            <div className="timeline-track-head" onPointerDown={e => e.stopPropagation()}>
              <span className="timeline-track-name">{track.name || `${track.type} · ${track.id}`}</span>
              {track.type === 'effect' && track.items.length === 0 && (
                <button
                  type="button"
                  aria-label={`Remove ${track.name || track.id}`}
                  onClick={() => applyTrackAction(removeEffectTrack(edl, track.id))}
                >×</button>
              )}
              {(track.type === 'video' || track.type === 'audio') && (
                <span className="timeline-track-mixer">
                  <button
                    type="button"
                    aria-label={`Mute ${track.name || track.id}`}
                    aria-pressed={Boolean(track.muted)}
                    onClick={() => applyTrackAction(updateTrackAudio(edl, { trackId: track.id, muted: !track.muted }))}
                  >M</button>
                  <button
                    type="button"
                    aria-label={`Solo ${track.name || track.id}`}
                    aria-pressed={Boolean(track.solo)}
                    onClick={() => applyTrackAction(updateTrackAudio(edl, { trackId: track.id, solo: !track.solo }))}
                  >S</button>
                  <input
                    type="range"
                    min={0}
                    max={MAX_TRACK_VOLUME}
                    step={0.05}
                    aria-label={`${track.name || track.id} volume`}
                    value={track.volume ?? 1}
                    onChange={e => applyTrackAction(updateTrackAudio(edl, { trackId: track.id, volume: Number(e.target.value) }))}
                  />
                  <span>{Math.round((track.volume ?? 1) * 100)}%</span>
                  {track.type === 'audio' && track.items.length === 0 && audioTrackCount > 1 && (
                    <button
                      type="button"
                      aria-label={`Remove ${track.name || track.id}`}
                      onClick={() => applyTrackAction(removeAudioTrack(edl, track.id))}
                    >×</button>
                  )}
                </span>
              )}
            </div>
            {trackItems.map(item => <button key={item.id} className="timeline-clip"
              aria-pressed={ui.selectedId === item.id} aria-label={item.id + ', ' + item.start + ' seconds'}
              style={{ left: item.start * ui.zoom, width: item.duration * ui.zoom }}
              onClick={() => ui.select(item.id)} onPointerDown={event => begin(event, item, track)}
              onPointerMove={event => {
                const drag = gesture.current;
                if (drag?.pointer !== event.pointerId) return;
                const el = scroller.current;
                const bounds = el.getBoundingClientRect();
                if (event.clientX > bounds.right - 24) el.scrollLeft += 24;
                else if (event.clientX < bounds.left + 24) el.scrollLeft -= 24;
                const result = proposal(event, drag);
                const switchingTrack = Boolean(result.targetTrackId && result.targetTrackId !== drag.trackId);
                setDropTrackId(switchingTrack ? result.targetTrackId : null);
                setInsertion(result.insertion ?? null);
                setDraft(switchingTrack ? null : (result.edl ?? null));
                setMessage(result.error ?? '');
              }}
              onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
              onLostPointerCapture={event => finish(event, false)}>
              <span data-edge="left" title="Trim start" />
              {track.type === 'effect' && track.items.length === 0 && (
                <button
                  type="button"
                  aria-label={`Remove ${track.name || track.id}`}
                  onClick={() => applyTrackAction(removeEffectTrack(edl, track.id))}
                >×</button>
              )}
              {(track.type === 'video' || track.type === 'audio') && (
                <ClipMediaOverlay
                  item={item}
                  edl={visible}
                  trackType={track.type}
                  viewport={viewport}
                  zoom={ui.zoom}
                  token={token}
                  userId={userId}
                  isDragging={dragging || ui.adjusting}
                />
              )}
              {(track.type === 'video' || track.type === 'audio' || track.type === 'effect') && item.keyframes && item.duration > 0 && (
                <span className="timeline-kf-dots" aria-hidden="true">
                  {Array.from(new Set(
                    Object.values(item.keyframes).flat().map(kf => Number(kf.t.toFixed(3)))
                  )).map(t => (
                    <span key={t} className="timeline-kf-dot"
                      style={{ left: `${Math.max(0, Math.min(100, (t / item.duration) * 100))}%` }} />
                  ))}
                </span>
              )}
              <span className="timeline-label">
                {track.type === 'effect'
                  ? `${EFFECT_PRESET_MAP.get(item.type)?.label || item.type}${item.enabled === false ? ' · Off' : ''}`
                  : (item.text ?? item.id)}
                {track.type === 'effect' && track.items.length === 0 && (
                <button
                  type="button"
                  aria-label={`Remove ${track.name || track.id}`}
                  onClick={() => applyTrackAction(removeEffectTrack(edl, track.id))}
                >×</button>
              )}
              {(track.type === 'video' || track.type === 'audio') && (item.speedCurve
                  ? ' · Curve'
                  : (item.speed ?? 1) !== 1
                    ? ` · ${Number((item.speed ?? 1).toFixed(2))}x`
                    : '')}
                {track.type === 'video' && item.audioDetached ? ' · (Audio detached)' : ''}
                {item.muted ? ' · (Muted)' : ''}
                {item.linkGroupId ? ' · (Linked)' : ''}
                {(item.volume ?? 1) !== 1 && !(track.type === 'video' && item.audioDetached) ? ` · ${Math.round((item.volume ?? 1) * 100)}%` : ''}
              </span>
              <span data-edge="right" title="Trim end" />
            </button>)}
            {track.type === 'video' && (() => {
              const sortedV = [...trackItems].sort((a, b) => a.start - b.start);
              const markersOut = [];
              for (let i = 1; i < sortedV.length; i++) {
                const prev = sortedV[i - 1];
                const cur = sortedV[i];
                const activeCut = isBoundaryCutTransition(cur.transition);
                const overlap = prev.start + prev.duration - cur.start;
                const touches = Math.abs(overlap) <= 1e-4;
                if (!activeCut && !touches) continue;
                const txLabel = activeCut
                  ? `${TRANSITION_PRESET_MAP.get(cur.transition.type)?.label || cur.transition.type} ${cur.transition.duration.toFixed(2)}s`
                  : '+';
                const leftPx = activeCut ? cur.start * ui.zoom : cur.start * ui.zoom - 13;
                const widthPx = activeCut ? Math.max(28, cur.transition.duration * ui.zoom) : 26;
                markersOut.push(
                  <div
                    key={'txm_' + cur.id}
                    className={`timeline-transition-marker ${activeCut ? 'is-active' : ''}`}
                    style={{ left: leftPx, width: widthPx }}
                    onPointerDown={e => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="timeline-transition-btn"
                      data-transition-boundary={cur.id}
                      aria-pressed={ui.selectedTransitionBoundaryId === cur.id}
                      aria-label={activeCut ? `Edit transition before ${cur.id}: ${txLabel}` : `Add transition between ${prev.id} and ${cur.id}`}
                      onClick={() => ui.selectTransitionBoundary(cur.id, cur.id)}
                    >
                      {txLabel}
                    </button>
                    {activeCut && (
                      <span
                        className="timeline-tx-resize"
                        data-tx-resize={cur.id}
                        role="separator"
                        aria-label={`Resize transition duration before ${cur.id}`}
                        title="Drag to resize transition duration"
                        onPointerDown={e => {
                          if (e.button !== 0 || !e.isPrimary) return;
                          e.stopPropagation();
                          e.currentTarget.setPointerCapture(e.pointerId);
                          const cap = maxSafeBoundaryDuration(sortedV, i, visible.fps);
                          txDragRef.current = {
                            pointerId: e.pointerId,
                            clipId: cur.id,
                            startX: e.clientX,
                            baseEdl: store.getState()._undoBase ?? edl,
                            baseDur: cur.transition.duration,
                            baseTx: { ...cur.transition },
                            cap: Math.max(MIN_TRANSITION_DURATION, cap),
                          };
                          ui.selectTransitionBoundary(cur.id, cur.id);
                        }}
                        onPointerMove={e => {
                          const td = txDragRef.current;
                          if (!td || td.pointerId !== e.pointerId) return;
                          const dxSec = (e.clientX - td.startX) / ui.zoom;
                          const nextDur = quantizeTransitionDuration(clamp(td.baseDur + dxSec, MIN_TRANSITION_DURATION, td.cap), td.baseEdl.fps);
                          const res = setClipTransition(td.baseEdl, { clipId: td.clipId, transition: { ...td.baseTx, duration: nextDur } });
                          if (res.edl) ui.previewChange(res.edl);
                        }}
                        onPointerUp={e => {
                          const td = txDragRef.current;
                          if (!td || td.pointerId !== e.pointerId) return;
                          txDragRef.current = null;
                          const s = store.getState();
                          if (s.adjusting && s.edl) s.change(s.edl);
                        }}
                        onPointerCancel={e => {
                          const td = txDragRef.current;
                          if (!td || td.pointerId !== e.pointerId) return;
                          txDragRef.current = null;
                          const s = store.getState();
                          if (s.adjusting) s.change(s._undoBase);
                        }}
                      />
                    )}
                  </div>,
                );
              }
              return markersOut;
            })()}
          </div>;
        })}
        {insertion !== null && <div aria-label="Insert clip here" className="timeline-playhead" style={{ left: insertion * ui.zoom, borderLeft: '3px dashed currentColor' }} />}
        <div aria-hidden="true" className="timeline-playhead" style={{ left: ui.playhead * ui.zoom }} />
      </div>
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
