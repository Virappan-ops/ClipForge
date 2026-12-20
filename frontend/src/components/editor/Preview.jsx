import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useVideoStream } from '../../hooks/useVideoStream.js';
import { assetMediaApi, videoMediaApi } from '../../services/videoStream.js';
import { AUDIO_DB_FLOOR, gainToDb } from '../../../../shared/edl/audio.mjs';
import { clipHasColorGrading, resolveEffectiveColorGrade } from '../../../../shared/edl/color.mjs';
import { evaluateTransitionProgress } from '../../../../shared/edl/transitions.mjs';
import { collectSortedEffects } from '../../../../shared/edl/effects.mjs';
import { activeItems, activeTransitionState } from './preview.js';
import { buildCssFilterFallback, createWebGl2ColorRenderer } from './colorPreview.js';
import { createWebGl2TransitionRenderer } from './transitionPreview.js';
import { createWebGl2EffectRenderer } from './effectPreview.js';

const elementSources = typeof WeakMap === 'function' ? new WeakMap() : null;

function ensureAudioGraph(graphRef) {
  if (graphRef.current) return graphRef.current;
  const Ctor = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (!Ctor) return null;
  try {
    const ctx = new Ctor();
    const masterGain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    masterGain.connect(analyser);
    analyser.connect(ctx.destination);
    graphRef.current = { ctx, masterGain, analyser };
    return graphRef.current;
  } catch {
    return null;
  }
}

function attachMediaGain(node, graph) {
  if (!node || !graph || !elementSources) return null;
  let entry = elementSources.get(node);
  if (entry && entry.ctx === graph.ctx) return entry.gainNode;
  try {
    const source = graph.ctx.createMediaElementSource(node);
    const gainNode = graph.ctx.createGain();
    source.connect(gainNode);
    gainNode.connect(graph.masterGain);
    entry = { ctx: graph.ctx, gainNode };
    elementSources.set(node, entry);
    return gainNode;
  } catch {
    return null;
  }
}

function MediaLayer({
  resourceRef,
  layer,
  resolution,
  preset,
  token,
  playing,
  ready,
  audioGraphRef,
  compareOriginal,
  onVideoNode,
  inTransitionComposite,
  fallbackOpacity,
}) {
  const ref = useRef(null);
  const glCanvasRef = useRef(null);
  const glRendererRef = useRef(null);
  const activeColorRef = useRef(null);
  const [glFallback, setGlFallback] = useState(false);
  const [glPainted, setGlPainted] = useState(false);
  const [error, setError] = useState('');
  const { track, item, sourceTime, instantSpeed, transform, gain } = layer;
  const isGradedClip = track === 'video' && !compareOriginal && clipHasColorGrading(item);
  const colorKey = useMemo(
    () => (isGradedClip ? JSON.stringify(resolveEffectiveColorGrade(item.color)) : ''),
    [isGradedClip, item.color],
  );
  const activeColor = useMemo(
    () => (colorKey ? resolveEffectiveColorGrade(item.color) : null),
    [colorKey, item.color],
  );
  activeColorRef.current = activeColor;
  const api = resourceRef.resourceType === 'asset' ? assetMediaApi : videoMediaApi;
  const stream = useVideoStream(resourceRef.id, token, Boolean(resourceRef.id && token), api);

  const ensureGlRenderer = useCallback((canvasEl) => {
    if (!canvasEl || glFallback) return null;
    if (glRendererRef.current && glRendererRef.current.canvas === canvasEl) {
      return glRendererRef.current;
    }
    if (glRendererRef.current) {
      glRendererRef.current.dispose();
      glRendererRef.current = null;
    }
    const created = createWebGl2ColorRenderer(canvasEl);
    if (!created) {
      setGlFallback(true);
      return null;
    }
    glRendererRef.current = created;
    return created;
  }, [glFallback]);

  const drawGradedFrame = useCallback(() => {
    const color = activeColorRef.current;
    if (!color) {
      setGlPainted(false);
      return false;
    }
    const videoEl = ref.current;
    const canvasEl = glCanvasRef.current;
    if (!videoEl || !canvasEl) return false;
    const renderer = ensureGlRenderer(canvasEl);
    if (!renderer) {
      setGlPainted(false);
      return false;
    }
    const ok = renderer.draw(videoEl, color);
    setGlPainted(ok);
    return ok;
  }, [ensureGlRenderer]);

  useEffect(() => () => {
    if (track === 'video') onVideoNode?.(item.id, null);
    if (glRendererRef.current) {
      glRendererRef.current.dispose();
      glRendererRef.current = null;
    }
  }, [track, item.id, onVideoNode]);

  useEffect(() => {
    if (track === 'video') onVideoNode?.(item.id, ref.current);
  }, [track, item.id, onVideoNode]);

  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return undefined;
    setError('');
    if (stream.url) {
      node.src = stream.url;
    } else {
      node.pause();
      node.removeAttribute('src');
      node.load();
    }
    return () => {
      ready.current.delete(item.id);
      if (node) {
        node.pause();
        node.removeAttribute('src');
        node.load();
      }
    };
  }, [stream.url, item.id, ready]);

  function sync(node) {
    if (!node) return;
    const silent = (track === 'video' && item.audioDetached) || gain <= 0;
    const graph = audioGraphRef?.current;
    const gainNode = graph ? attachMediaGain(node, graph) : null;
    if (gainNode) {
      gainNode.gain.setTargetAtTime(silent ? 0 : gain, graph.ctx.currentTime, 0.015);
      node.muted = silent;
      node.volume = 1;
    } else {
      node.muted = silent;
      node.volume = silent ? 0 : Math.min(1, gain);
    }
    if (!node.readyState) return;
    if (Math.abs(node.currentTime - sourceTime) > (playing ? 0.15 : 0.001)) node.currentTime = sourceTime;
    try {
      node.playbackRate = Math.min(8, Math.max(0.25, instantSpeed ?? item.speed ?? 1));
      if ('preservesPitch' in node) node.preservesPitch = item.maintainPitch !== false;
      if (!playing) node.pause();
      else if (node.paused) node.play().catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    } catch (e) { setError(e.message); }
  }

  useEffect(() => { sync(ref.current); });

  useLayoutEffect(() => {
    if (track !== 'video') return undefined;
    drawGradedFrame();
    return undefined;
  }, [track, colorKey, sourceTime, glFallback, drawGradedFrame]);

  useEffect(() => {
    if (track !== 'video') return undefined;
    const videoEl = ref.current;
    const canvasEl = glCanvasRef.current;
    if (!videoEl || !canvasEl) return undefined;

    const onFrameEvent = () => {
      if (activeColorRef.current) drawGradedFrame();
    };
    const onContextLost = (event) => {
      event.preventDefault();
      glRendererRef.current = null;
      setGlPainted(false);
    };
    const onContextRestored = () => {
      if (activeColorRef.current) drawGradedFrame();
    };

    for (const evt of ['loadeddata', 'canplay', 'canplaythrough', 'seeked', 'playing', 'timeupdate']) {
      videoEl.addEventListener(evt, onFrameEvent);
    }
    canvasEl.addEventListener('webglcontextlost', onContextLost);
    canvasEl.addEventListener('webglcontextrestored', onContextRestored);

    let rafId = 0;
    if (playing) {
      const pump = () => {
        if (activeColorRef.current) drawGradedFrame();
        rafId = requestAnimationFrame(pump);
      };
      rafId = requestAnimationFrame(pump);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      for (const evt of ['loadeddata', 'canplay', 'canplaythrough', 'seeked', 'playing', 'timeupdate']) {
        videoEl.removeEventListener(evt, onFrameEvent);
      }
      canvasEl.removeEventListener('webglcontextlost', onContextLost);
      canvasEl.removeEventListener('webglcontextrestored', onContextRestored);
    };
  }, [track, playing, glFallback, drawGradedFrame]);

  const displayError = stream.error?.message || error;
  const loading = stream.pending;
  const [resW, resH] = resolution ?? [1080, 1920];
  const baseTransformStyle = track === 'video' && transform ? {
    objectFit: preset === 'gameplay_full' ? 'cover' : 'contain',
    transform: `translate(${(transform.x / resW) * 100}%, ${(transform.y / resH) * 100}%) rotate(${transform.rotation}deg) scale(${transform.scale})`,
    transformOrigin: 'center center',
    opacity: transform.opacity,
  } : undefined;
  const usingWebGl = Boolean(!inTransitionComposite && activeColor && !glFallback && glPainted);
  const videoStyle = track === 'video'
    ? {
      ...(baseTransformStyle ?? {}),
      ...(activeColor && (glFallback || !glPainted) ? { filter: buildCssFilterFallback(activeColor) } : {}),
      ...(fallbackOpacity !== undefined ? { opacity: fallbackOpacity } : {}),
      ...(usingWebGl || inTransitionComposite ? { opacity: 0 } : {}),
    }
    : undefined;
  const canvasStyle = baseTransformStyle ?? { objectFit: preset === 'gameplay_full' ? 'cover' : 'contain' };

  if (track === 'audio') {
    return <>
      {displayError ? <p role="status">Audio unavailable: {displayError}</p> : loading && <p>Loading audio…</p>}
      <audio
        ref={ref}
        crossOrigin="anonymous"
        preload="auto"
        onLoadedMetadata={e => sync(e.currentTarget)}
        onLoadedData={() => ready.current.add(item.id)}
        onError={() => {
          ready.current.delete(item.id);
          if (!stream.recover()) setError('Media decoding failed');
        }}
      />
    </>;
  }

  return <>
    {displayError ? <p role="status">Proxy unavailable: {displayError}</p> : loading && <p>Loading proxy…</p>}
    <video ref={ref} crossOrigin="anonymous" hidden={loading || Boolean(displayError)} className="absolute inset-0 h-full w-full object-contain"
    style={videoStyle}
    playsInline preload="auto" onLoadedMetadata={e => sync(e.currentTarget)}
    onLoadedData={() => ready.current.add(item.id)}
    onError={() => {
      ready.current.delete(item.id);
      if (!stream.recover()) setError('Media decoding failed');
    }} />
    {track === 'video' && !glFallback && (
      <canvas
        ref={glCanvasRef}
        hidden={loading || Boolean(displayError) || !usingWebGl}
        aria-label="Graded video preview"
        data-color-graded={usingWebGl ? 'true' : 'false'}
        className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        style={canvasStyle}
      />
    )}
  </>;
}

export default function Preview({ store, ui, token, cues = [] }) {
  const canvas = useRef(null);
  const txCanvasRef = useRef(null);
  const txRendererRef = useRef(null);
  const fxCanvasRef = useRef(null);
  const fxRendererRef = useRef(null);
  const fxScratchRef = useRef(null);
  const lastFxPlayheadRef = useRef(0);
  const lastFxSeekRef = useRef(ui.seekRevision);
  const videoNodesRef = useRef(new Map());
  const ready = useRef(new Set());
  const audioGraphRef = useRef(null);
  const [meterDb, setMeterDb] = useState(AUDIO_DB_FLOOR);
  const [txFallback, setTxFallback] = useState(false);
  const [txPainted, setTxPainted] = useState(false);
  const [fxFallback, setFxFallback] = useState(false);
  const [fxPainted, setFxPainted] = useState(false);

  const registerVideoNode = useCallback((id, node) => {
    if (node) videoNodesRef.current.set(id, node);
    else videoNodesRef.current.delete(id);
  }, []);

  useEffect(() => () => {
    if (txRendererRef.current) {
      txRendererRef.current.dispose();
      txRendererRef.current = null;
    }
    if (fxRendererRef.current) {
      fxRendererRef.current.dispose();
      fxRendererRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!ui.playing) {
      return undefined;
    }
    const graph = ensureAudioGraph(audioGraphRef);
    if (graph?.ctx?.state === 'suspended') {
      graph.ctx.resume().catch(() => {});
    }
    let frame;
    let last = performance.now();
    const samples = graph ? new Float32Array(graph.analyser.fftSize) : null;
    function tick(now) {
      const state = store.getState();
      const currentActive = activeItems(state.edl, state.playhead);
      const waiting = currentActive.some(({ track, item, resourceRef }) =>
        track !== 'text' && token && resourceRef && !item.reverse && !ready.current.has(item.id));
      const time = Math.min(state.edl.duration, state.playhead + (waiting ? 0 : (now - last) / 1000));
      last = now;
      if (graph && samples) {
        graph.analyser.getFloatTimeDomainData(samples);
        let peak = 0;
        for (let i = 0; i < samples.length; i += 1) {
          const abs = Math.abs(samples[i]);
          if (abs > peak) peak = abs;
        }
        setMeterDb(gainToDb(peak));
      } else {
        const audiblePeak = currentActive.reduce((max, layer) => (layer.track !== 'text' ? Math.max(max, layer.gain ?? 0) : max), 0);
        setMeterDb(gainToDb(audiblePeak > 0 ? Math.min(1, audiblePeak * 0.5) : 0));
      }
      store.setState({ playhead: time, playing: time < state.edl.duration });
      if (time < state.edl.duration) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      setMeterDb(AUDIO_DB_FLOOR);
    };
  }, [ui.playing, store, token]);

  const active = activeItems(ui.edl, ui.playhead);
  const txState = activeTransitionState(ui.edl, ui.playhead);
  const inCutTx = txState.kind === 'transition';
  const txRef = useRef(null);
  txRef.current = inCutTx ? { txState, edl: ui.edl, compareOriginal: Boolean(ui.compareOriginal) } : null;

  const drawTransitionComposite = useCallback(() => {
    const info = txRef.current;
    if (!info || txFallback) {
      setTxPainted(false);
      return false;
    }
    const { txState: state, edl: curEdl, compareOriginal: cmp } = info;
    const canvasEl = txCanvasRef.current;
    const videoA = videoNodesRef.current.get(state.outgoing.id);
    const videoB = videoNodesRef.current.get(state.incoming.id);
    if (!canvasEl || !videoA || !videoB) {
      setTxPainted(false);
      return false;
    }
    if (txRendererRef.current && txRendererRef.current.canvas !== canvasEl) {
      txRendererRef.current.dispose();
      txRendererRef.current = null;
    }
    if (!txRendererRef.current) {
      const created = createWebGl2TransitionRenderer(canvasEl);
      if (!created) {
        setTxFallback(true);
        setTxPainted(false);
        return false;
      }
      txRendererRef.current = created;
    }
    const resolvedA = !cmp && clipHasColorGrading(state.outgoing)
      ? resolveEffectiveColorGrade(state.outgoing.color)
      : null;
    const resolvedB = !cmp && clipHasColorGrading(state.incoming)
      ? resolveEffectiveColorGrade(state.incoming.color)
      : null;
    const ok = txRendererRef.current.draw({
      videoA,
      videoB,
      resolvedA,
      resolvedB,
      transition: state.boundary.transition,
      progress: state.p,
      resolution: curEdl.resolution,
    });
    setTxPainted(ok);
    return ok;
  }, [txFallback]);

  const txKey = inCutTx
    ? `${txState.outgoing.id}:${txState.incoming.id}:${JSON.stringify(txState.boundary.transition)}`
    : '';

  useLayoutEffect(() => {
    if (!inCutTx) {
      setTxPainted(false);
      return undefined;
    }
    drawTransitionComposite();
    return undefined;
  }, [inCutTx, txKey, ui.playhead, ui.compareOriginal, drawTransitionComposite]);

  useEffect(() => {
    if (!inCutTx || txFallback) return undefined;
    const videoA = videoNodesRef.current.get(txState.outgoing.id);
    const videoB = videoNodesRef.current.get(txState.incoming.id);
    const canvasEl = txCanvasRef.current;
    const onFrame = () => { drawTransitionComposite(); };
    const onLost = (e) => {
      e.preventDefault();
      txRendererRef.current = null;
      setTxPainted(false);
    };
    const onRestored = () => { drawTransitionComposite(); };
    for (const v of [videoA, videoB]) {
      if (!v) continue;
      for (const evt of ['loadeddata', 'canplay', 'seeked', 'playing', 'timeupdate']) {
        v.addEventListener(evt, onFrame);
      }
    }
    canvasEl?.addEventListener('webglcontextlost', onLost);
    canvasEl?.addEventListener('webglcontextrestored', onRestored);
    let rafId = 0;
    if (ui.playing) {
      const pump = () => {
        drawTransitionComposite();
        rafId = requestAnimationFrame(pump);
      };
      rafId = requestAnimationFrame(pump);
    }
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      for (const v of [videoA, videoB]) {
        if (!v) continue;
        for (const evt of ['loadeddata', 'canplay', 'seeked', 'playing', 'timeupdate']) {
          v.removeEventListener(evt, onFrame);
        }
      }
      canvasEl?.removeEventListener('webglcontextlost', onLost);
      canvasEl?.removeEventListener('webglcontextrestored', onRestored);
    };
  }, [inCutTx, txKey, ui.playing, txFallback, txState.outgoing?.id, txState.incoming?.id, drawTransitionComposite]);

  const fadeCurtain = useMemo(() => {
    if (txState.kind !== 'clip' || !txState.fade) return null;
    const { edge, start, duration, transition } = txState.fade;
    const u = Math.max(0, Math.min(1, (ui.playhead - start) / Math.max(1e-4, duration)));
    const eased = evaluateTransitionProgress(u, transition.easing ?? 'easeInOut');
    return {
      color: transition.flashColor || '#000000',
      opacity: edge === 'in' ? 1 - eased : eased,
    };
  }, [txState, ui.playhead]);

  const activeEffects = useMemo(
    () => collectSortedEffects(ui.edl)
      .map(e => e.item)
      .filter(fx => fx.enabled !== false && ui.playhead >= fx.start && ui.playhead < fx.start + fx.duration),
    [ui.edl, ui.playhead],
  );
  const hasActiveEffects = activeEffects.length > 0 && !ui.compareOriginal;
  const fxKey = hasActiveEffects ? activeEffects.map(f => `${f.id}:${f.type}`).join('|') : '';
  const fxStateRef = useRef(null);
  fxStateRef.current = hasActiveEffects
    ? { activeEffects, active, inCutTx, txFallback, txPainted, edl: ui.edl, playhead: ui.playhead, playing: ui.playing }
    : null;

  const drawEffectsComposite = useCallback(() => {
    const st = fxStateRef.current;
    const fxEl = fxCanvasRef.current;
    if (!st || !fxEl || fxFallback) return false;
    if (!fxRendererRef.current) {
      fxRendererRef.current = createWebGl2EffectRenderer(fxEl);
      if (!fxRendererRef.current) {
        setFxFallback(true);
        return false;
      }
    }
    let sourceEl;
    if (st.inCutTx && !st.txFallback && st.txPainted && txCanvasRef.current && txCanvasRef.current.width > 0) {
      sourceEl = txCanvasRef.current;
    } else {
      const vLayer = st.active.find(l => l.track === 'video');
      const vNode = vLayer ? videoNodesRef.current.get(vLayer.item.id) : null;
      if (!vNode || vNode.readyState < 2 || vNode.videoWidth <= 0) return false;
      const graded = vNode.nextElementSibling?.dataset?.colorGraded === 'true' && !vNode.nextElementSibling.hidden
        ? vNode.nextElementSibling
        : null;
      const rawSrc = graded || vNode;
      const [resW, resH] = st.edl.resolution ?? [1080, 1920];
      const maxEdge = 480;
      const scaleOut = Math.min(1, maxEdge / Math.max(resW, resH));
      const cw = Math.max(2, Math.round((resW * scaleOut) / 2) * 2);
      const ch = Math.max(2, Math.round((resH * scaleOut) / 2) * 2);
      if (!fxScratchRef.current && typeof document !== 'undefined') {
        fxScratchRef.current = document.createElement('canvas');
      }
      const scratch = fxScratchRef.current;
      if (!scratch) return false;
      if (scratch.width !== cw || scratch.height !== ch) {
        scratch.width = cw;
        scratch.height = ch;
      }
      const sctx = scratch.getContext('2d');
      if (!sctx) return false;
      sctx.clearRect(0, 0, cw, ch);
      sctx.fillStyle = '#000000';
      sctx.fillRect(0, 0, cw, ch);
      const sw = rawSrc.videoWidth || rawSrc.width || cw;
      const sh = rawSrc.videoHeight || rawSrc.height || ch;
      const cover = st.edl.layout?.preset === 'gameplay_full';
      const ratio = cover ? Math.max(cw / sw, ch / sh) : Math.min(cw / sw, ch / sh);
      const dw = sw * ratio;
      const dh = sh * ratio;
      const tf = vLayer.transform;
      sctx.save();
      if (tf) {
        sctx.globalAlpha = Math.max(0, Math.min(1, tf.opacity ?? 1));
        sctx.translate(cw / 2 + ((tf.x ?? 0) / resW) * cw, ch / 2 + ((tf.y ?? 0) / resH) * ch);
        sctx.rotate(((tf.rotation ?? 0) * Math.PI) / 180);
        sctx.scale(tf.scale ?? 1, tf.scale ?? 1);
      } else {
        sctx.translate(cw / 2, ch / 2);
      }
      sctx.drawImage(rawSrc, -dw / 2, -dh / 2, dw, dh);
      sctx.restore();
      sourceEl = scratch;
    }
    const ok = fxRendererRef.current.render(sourceEl, st.activeEffects, st.playhead, Boolean(st.playing));
    if (ok) setFxPainted(true);
    return ok;
  }, [fxFallback]);

  useLayoutEffect(() => {
    if (!hasActiveEffects) {
      setFxPainted(false);
      fxRendererRef.current?.clearHistory();
      lastFxPlayheadRef.current = ui.playhead;
      return;
    }
    if (ui.seekRevision !== lastFxSeekRef.current || !ui.playing || ui.playhead < lastFxPlayheadRef.current || Math.abs(ui.playhead - lastFxPlayheadRef.current) > 0.25) {
      fxRendererRef.current?.clearHistory();
    }
    lastFxPlayheadRef.current = ui.playhead;
    lastFxSeekRef.current = ui.seekRevision;
    drawEffectsComposite();
  }, [hasActiveEffects, fxKey, ui.playhead, ui.playing, ui.seekRevision, ui.edl, drawEffectsComposite]);

  useEffect(() => {
    const fxEl = fxCanvasRef.current;
    if (!hasActiveEffects || !fxEl || fxFallback) return undefined;
    const onLost = (e) => {
      e.preventDefault();
      fxRendererRef.current?.clearHistory();
      fxRendererRef.current = null;
      setFxPainted(false);
    };
    const onRestored = () => {
      drawEffectsComposite();
    };
    const onFrame = () => {
      drawEffectsComposite();
    };
    fxEl.addEventListener('webglcontextlost', onLost);
    fxEl.addEventListener('webglcontextrestored', onRestored);
    const vLayer = active.find(l => l.track === 'video');
    const vNode = vLayer ? videoNodesRef.current.get(vLayer.item.id) : null;
    if (vNode) {
      for (const evt of ['loadeddata', 'canplay', 'seeked', 'playing', 'timeupdate']) {
        vNode.addEventListener(evt, onFrame);
      }
    }
    let raf = 0;
    if (ui.playing) {
      const pump = () => {
        drawEffectsComposite();
        raf = requestAnimationFrame(pump);
      };
      raf = requestAnimationFrame(pump);
    }
    return () => {
      if (raf) cancelAnimationFrame(raf);
      fxEl.removeEventListener('webglcontextlost', onLost);
      fxEl.removeEventListener('webglcontextrestored', onRestored);
      if (vNode) {
        for (const evt of ['loadeddata', 'canplay', 'seeked', 'playing', 'timeupdate']) {
          vNode.removeEventListener(evt, onFrame);
        }
      }
    };
  }, [hasActiveEffects, fxKey, ui.playing, fxFallback, active, drawEffectsComposite]);

  const time = ui.playhead * 100;
  const phrase = cues.find(cue => time >= cue.s && time < cue.e);
  useEffect(() => {
    const ctx = canvas.current.getContext('2d');
    ctx.clearRect(0, 0, 360, 640);
    ctx.font = '20px system-ui';
    ctx.fillStyle = getComputedStyle(canvas.current).color;
    ctx.textAlign = 'center';
    active.filter(layer => layer.track === 'text').forEach(({ item }, i) => ctx.fillText(item.text, 180, 520 + i * 24, 340));
  });

  const displayDb = ui.playing ? meterDb : AUDIO_DB_FLOOR;
  const meterLabel = displayDb <= AUDIO_DB_FLOOR + 0.5 ? '-inf dB' : `${displayDb.toFixed(1)} dB`;

  return <section aria-label="Approximate preview"><h2>Timeline preview</h2>
    <p role="status">Edited duration {ui.edl.duration.toFixed(2)} s</p>
    <div className="relative w-64 aspect-[9/16] overflow-hidden bg-[var(--surface)]"
      style={{ aspectRatio: `${ui.edl.resolution[0]} / ${ui.edl.resolution[1]}` }}>
      {active.filter(layer => layer.track !== 'text').map(layer => {
        const ref = layer.resourceRef;
        const isTxLayer = Boolean(inCutTx && layer.track === 'video' &&
          (layer.item.id === txState.outgoing.id || layer.item.id === txState.incoming.id));
        const fbOpacity = isTxLayer && txFallback
          ? (layer.item.id === txState.incoming.id ? txState.p : 1 - txState.p)
          : undefined;
        return ref && token && !layer.item.reverse ?
          <MediaLayer
            key={layer.item.id + ref.resourceType + ref.id}
            resourceRef={ref}
            layer={layer}
            resolution={ui.edl.resolution}
            preset={ui.edl.layout.preset}
            token={token}
            playing={ui.playing}
            ready={ready}
            audioGraphRef={audioGraphRef}
            compareOriginal={Boolean(ui.compareOriginal)}
            onVideoNode={registerVideoNode}
            inTransitionComposite={Boolean(isTxLayer && txPainted && !txFallback)}
            fallbackOpacity={fbOpacity}
          /> :
          <p key={layer.item.id}>Preview unavailable for this clip.</p>;
      })}
      <canvas
        ref={txCanvasRef}
        hidden={!inCutTx || txFallback || !txPainted}
        aria-label="Transition video preview"
        data-transition-active={inCutTx ? txState.boundary.transition.type : 'none'}
        className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        style={{ objectFit: ui.edl.layout.preset === 'gameplay_full' ? 'cover' : 'contain' }}
      />
      {fadeCurtain && (
        <div
          aria-label="Clip fade preview"
          className="pointer-events-none absolute inset-0"
          style={{ backgroundColor: fadeCurtain.color, opacity: fadeCurtain.opacity }}
        />
      )}
      {!fxFallback && (
        <canvas
          ref={fxCanvasRef}
          hidden={!hasActiveEffects || !fxPainted}
          aria-label="Video effect preview"
          data-effect-active={hasActiveEffects ? activeEffects.map(e => e.type).join(',') : 'none'}
          className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        />
      )}
      <canvas ref={canvas} width="360" height="640" className="pointer-events-none absolute inset-0 h-full w-full" />
      {phrase && <div aria-label="Caption preview" className="editor-caption-preview" data-preset={ui.edl.captions.presetId}>
        {phrase.words.map(({w,s}, index) => <span key={index} data-highlighted={time >= s}>{w}{' '}</span>)}
      </div>}
    </div>
    <button onClick={() => {
      const graph = ensureAudioGraph(audioGraphRef);
      if (graph?.ctx?.state === 'suspended') graph.ctx.resume().catch(() => {});
      togglePlay(store);
    }}>{ui.playing ? 'Pause' : 'Play'}</button>
    <div role="status" aria-label="Master audio meter" className="mt-1 flex items-center gap-2 text-xs">
      <span>Master level</span>
      <meter min={-60} max={6} value={Math.max(-60, Math.min(6, displayDb))} aria-label="Master audio meter bar" />
      <span>{meterLabel}</span>
    </div>
    <small> Approximate proxy preview with plain text. Layout, styling and effects are omitted.</small>
  </section>;
}

export function togglePlay(store) {
  store.setState(s => ({ playing: !s.playing, playhead: s.playhead >= s.edl.duration ? 0 : s.playhead }));
}
