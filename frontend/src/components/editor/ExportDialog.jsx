import { useEffect, useRef, useState } from 'react';
import { useBrandKits } from '../../hooks/useBrandStudio.js';
import { useEditorExport } from '../../hooks/useEditorExport.js';
import { needsRenderWarning } from './timeline.js';
import { exportableRevision, exportSettings } from '../../services/edits.js';

export default function ExportDialog({ id, token, store, ui, caption }) {
  const dialog = useRef(null);
  const [open,setOpen] = useState(false);
  const {kits,error:kitError} = useBrandKits(token,open);
  const { row, busy, error, act } = useEditorExport(store, id, token);
  useEffect(() => {
    const element = dialog.current;
    return () => element.close();
  }, []);
  const edl = ui.edl;
  const [w,h] = edl.resolution;
  const edge = Math.min(w,h);
  const aspect = w === h ? '1:1' : w > h ? '16:9' : '9:16';
  function settings(size, ratio, fps) {
    ui.change(exportSettings(edl,size,ratio,fps));
  }
  const draft = ui.shortStatus === 'draft';
  function setWatermark(id) {
    const { watermarkKitId: previous, ...input } = edl;
    if (id !== (previous ?? '')) ui.change(id ? {...input,watermarkKitId:id} : input);
  }
  return <><button onClick={() => { setOpen(true); dialog.current.showModal(); }}>Export MP4</button>
    <dialog aria-label="Export MP4" ref={dialog} onClose={() => setOpen(false)} onCancel={event => { if (busy) event.preventDefault(); }}
      onKeyDown={event => event.stopPropagation()}>
      <h2>Export MP4</h2>
      <fieldset disabled={!draft || busy}>
        <label>Short edge <select value={edge} onChange={e => settings(Number(e.target.value),aspect,edl.fps)}>
          <option>720</option><option>1080</option></select></label>
        <label>Aspect ratio <select value={aspect} onChange={e => settings(edge,e.target.value,edl.fps)}>
          <option>9:16</option><option>1:1</option><option>16:9</option></select></label>
        <label>FPS <select value={edl.fps} onChange={e => settings(edge,aspect,Number(e.target.value))}>
          <option>24</option><option>30</option></select></label>
        <label><input type="checkbox" checked={Boolean(edl.captions && edl.captions.enabled !== false)}
          onChange={event => edl.captions
            ? ui.change({ ...edl, captions: { ...edl.captions, enabled: event.target.checked } })
            : caption.selectTranscript()} />Burn captions</label>
        <label>Watermark <select value={edl.watermarkKitId ?? ''} onChange={event => setWatermark(event.target.value)}>
          <option value="">Off</option>
          {edl.watermarkKitId && !kits.some(kit => kit.id === edl.watermarkKitId && kit.hasLogo) &&
            <option value={edl.watermarkKitId}>Saved kit unavailable</option>}
          {kits.filter(kit => kit.hasLogo).map(kit => <option key={kit.id} value={kit.id}>{kit.name}</option>)}
        </select></label>
        {kitError && <p role="alert">{kitError}</p>}
      </fieldset>
      {draft && ui.editRevision == null && <p>Save this older draft once to enable export. <button
        disabled={ui.dirty || ui.saveStatus !== 'idle'} onClick={() => store.setState({dirty:true})}>Save draft</button></p>}
      {draft && <><p>Revision {ui.revision} · {ui.dirty ? 'Unsaved changes' : ui.saveStatus === 'idle' ? 'Saved' : ui.saveStatus}</p>
        {needsRenderWarning(edl) && <p>Editable in timeline. Not yet renderable.</p>}
        <button disabled={busy || caption.loading || !exportableRevision(ui) || needsRenderWarning(edl) ||
          (edl.captions && edl.captions.enabled !== false && !caption.matched)} onClick={() => act('start')}>Start export</button></>}
      {row && row.status !== 'draft' && <p role="status">{row.canRetry ? 'Render failed' :
        row.status === 'approved' ? 'Queued' : row.status} {row.status === 'rendering' && row.percent != null && row.percent+'%'}</p>}
      {row?.error && <p role="alert">{row.error}</p>}
      {row?.status === 'ready' && <button disabled={busy} onClick={() => act('download')}>Download MP4</button>}
      {(error || caption.error) && <p role="alert">{error || caption.error}</p>}
      <button disabled={busy} onClick={() => dialog.current.close()}>Close</button>
    </dialog></>;
}
