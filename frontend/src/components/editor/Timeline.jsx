import { useRef, useState } from 'react';
import { useStore } from 'zustand';
import { clamp, editTimeline, needsRenderWarning, pixelsToSeconds, rulerTicks, snapTargets, snapTime, wantsShortcut } from './timeline.js';
import './Timeline.css';

export default function Timeline({ edl, onChange, store, markers = [], sceneCuts = [] }) {
  const ui = useStore(store);
  const gesture = useRef(null);
  const scroller = useRef(null);
  const [draft, setDraft] = useState(null);
  const [message, setMessage] = useState('');
  const visible = draft ?? edl;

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

  function begin(event, item) {
    if (gesture.current || event.button !== 0 || !event.isPrimary) return;
    const node = event.currentTarget;
    const type = event.target.dataset.edge ?? 'move';
    node.focus();
    node.setPointerCapture(event.pointerId);
    gesture.current = { item, type, pointer: event.pointerId, x: event.clientX,
      scroll: scroller.current.scrollLeft, base: edl, zoom: ui.zoom,
      targets: ui.snapping ? snapTargets(edl, item.id, ui.playhead, markers, sceneCuts) : [] };
    ui.select(item.id);
    setMessage('');
  }

  function proposal(event, drag) {
    const { type, item, zoom, targets } = drag;
    const dx = event.clientX - drag.x + scroller.current.scrollLeft - drag.scroll;
    if (!dx) return {};
    const origin = type === 'right' ? item.start + item.duration : item.start;
    const change = time => editTimeline(drag.base, { type, id: item.id, time });
    const time = snapTime(origin + pixelsToSeconds(dx, zoom), type === 'move' ? [0, item.duration] : [0],
      targets, zoom, value => Boolean(change(value).edl));
    return change(time);
  }

  function finish(event, commit) {
    const drag = gesture.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    gesture.current = null;
    setDraft(null);
    setMessage('');
    if (commit && edl === drag.base) {
      const result = proposal(event, drag);
      if (result.edl) onChange(result.edl);
      if (result.error) setMessage(result.error);
    }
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
      <output>Playhead {ui.playhead.toFixed(2)} s</output>
    </div>
    {needsRenderWarning(visible) && <p>Editable in timeline. Not yet renderable.</p>}
    <div className="timeline-scroll" ref={scroller}>
      <div className="timeline-canvas" style={{ width: edl.duration * ui.zoom }}>
        <div className="timeline-ruler" role="slider" aria-label="Playhead in seconds" tabIndex={0}
          aria-valuemin={0} aria-valuemax={edl.duration} aria-valuenow={ui.playhead}
          onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
            ui.seek(clamp(ui.playhead + (event.key === 'ArrowLeft' ? -1 : 1) / edl.fps, 0, edl.duration));
            event.preventDefault();
          }}
          onPointerDown={event => ui.seek(clamp(pixelsToSeconds(event.clientX - event.currentTarget.getBoundingClientRect().left, ui.zoom), 0, edl.duration))}>
          {rulerTicks(edl.duration, ui.zoom).map(time => <span key={time} style={{ left: time * ui.zoom }}>{time}s</span>)}
        </div>
        {visible.tracks.map(track => <div className="timeline-track" key={track.id} aria-label={track.type + ' track'}>
          <span className="timeline-track-name">{track.type} · {track.id}</span>
          {track.items.map(item => <button key={item.id} className="timeline-clip"
            aria-pressed={ui.selectedId === item.id} aria-label={item.id + ', ' + item.start + ' seconds'}
            style={{ left: item.start * ui.zoom, width: item.duration * ui.zoom }}
            onClick={() => ui.select(item.id)} onPointerDown={event => begin(event, item)}
            onPointerMove={event => {
              const drag = gesture.current;
              if (drag?.pointer !== event.pointerId) return;
              const result = proposal(event, drag);
              setDraft(result.edl ?? null);
              setMessage(result.error ?? '');
            }}
            onPointerUp={event => finish(event, true)} onPointerCancel={event => finish(event, false)}
            onLostPointerCapture={event => finish(event, false)}>
            <span data-edge="left" title="Trim start" /><span className="timeline-label">{item.text ?? item.id}</span>
            <span data-edge="right" title="Trim end" />
          </button>)}
        </div>)}
        <div aria-hidden="true" className="timeline-playhead" style={{ left: ui.playhead * ui.zoom }} />
      </div>
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
