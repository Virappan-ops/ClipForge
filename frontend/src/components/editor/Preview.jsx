import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { aiStudioApi } from '../../services/aiStudio.js';
import { activeItems, videoId } from './preview.js';

function MediaLayer({ id, layer, token, playing, ready }) {
  const ref = useRef(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const { track, item, sourceTime } = layer;
  useLayoutEffect(() => {
    const node = ref.current;
    const controller = new AbortController();
    let blobUrl;
    setLoading(true);
    setError('');
    aiStudioApi.proxy(id, token, controller.signal).then(blob => {
      if (!controller.signal.aborted) {
        blobUrl = URL.createObjectURL(blob);
        node.src = blobUrl;
        setLoading(false);
      }
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => {
      controller.abort();
      ready.current.delete(item.id);
      if (blobUrl) {
        if (node.getAttribute('src') === blobUrl) {
          node.pause();
          node.removeAttribute('src');
          node.load();
        }
        URL.revokeObjectURL(blobUrl);
        blobUrl = undefined;
      }
    };
  }, [id, token, item.id, ready]);
  function sync(node) {
    if (!node?.readyState) return;
    if (Math.abs(node.currentTime - sourceTime) > (playing ? 0.15 : 0.001)) node.currentTime = sourceTime;
    try {
      node.playbackRate = item.speed ?? 1;
      node.volume = Math.min(1, item.volume ?? 1);
      if (!playing) node.pause();
      else if (node.paused) node.play().catch(e => { if (e.name !== 'AbortError') setError(e.message); });
    } catch (e) { setError(e.message); }
  }
  useEffect(() => { sync(ref.current); });
  return <>
    {error ? <p role="status">Proxy unavailable: {error}</p> : loading && <p>Loading proxy…</p>}
    <video ref={ref} hidden={loading || Boolean(error) || track === 'audio'} className="absolute inset-0 h-full w-full object-contain"
    playsInline preload="auto" onLoadedMetadata={e => sync(e.currentTarget)}
    onLoadedData={() => ready.current.add(item.id)}
    onError={() => { ready.current.delete(item.id); setError('Media decoding failed'); }} />
  </>;
}

export default function Preview({ store, ui, token, cues = [] }) {
  const canvas = useRef(null);
  const ready = useRef(new Set());
  useEffect(() => {
    if (!ui.playing) return;
    let frame, last = performance.now();
    function tick(now) {
      const state = store.getState();
      const waiting = activeItems(state.edl, state.playhead).some(({ track, item, asset }) =>
        track !== 'text' && token && videoId(asset) && !item.reverse && !ready.current.has(item.id));
      const time = Math.min(state.edl.duration, state.playhead + (waiting ? 0 : (now - last) / 1000));
      last = now;
      store.setState({ playhead: time, playing: time < state.edl.duration });
      if (time < state.edl.duration) frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [ui.playing, store, token]);
  const active = activeItems(ui.edl, ui.playhead);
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
  return <section aria-label="Approximate preview"><h2>Timeline preview</h2>
    <div className="relative w-64 aspect-[9/16] bg-[var(--surface)]">
      {active.filter(layer => layer.track !== 'text').map(layer => {
        const id = videoId(layer.asset);
        return id && token && !layer.item.reverse ?
          <MediaLayer key={layer.item.id + id} id={id} layer={layer} token={token} playing={ui.playing} ready={ready} /> :
          <p key={layer.item.id}>Preview unavailable for this clip.</p>;
      })}
      <canvas ref={canvas} width="360" height="640" className="pointer-events-none absolute inset-0 h-full w-full" />
      {phrase && <div aria-label="Caption preview" className="editor-caption-preview" data-preset={ui.edl.captions.presetId}>
        {phrase.words.map(({w,s}, index) => <span key={index} data-highlighted={time >= s}>{w}{' '}</span>)}
      </div>}
    </div>
    <button onClick={() => togglePlay(store)}>{ui.playing ? 'Pause' : 'Play'}</button>
    <small> Approximate proxy preview with plain text. Layout, styling and effects are omitted.</small>
  </section>;
}

export function togglePlay(store) {
  store.setState(s => ({ playing: !s.playing, playhead: s.playhead >= s.edl.duration ? 0 : s.playhead }));
}
