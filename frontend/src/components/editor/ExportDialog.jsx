import { useEffect, useRef, useState } from 'react';
import { useBrandKits } from '../../hooks/useBrandStudio.js';
import { useEditorExport } from '../../hooks/useEditorExport.js';
import { needsRenderWarning } from './timeline.js';
import { exportableRevision, exportSettings } from '../../services/edits.js';
import { AnimatedSelect } from '../ui/Select.jsx';
import { Button } from '../ui/Surfaces.jsx';

export default function ExportDialog({ id, token, store, ui, caption, onReEdit, reEditing = false }) {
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
  function setBrandTemplate(id) {
    const { brandKitId: previous, ...input } = edl;
    if (id !== (previous ?? '')) ui.change(id ? {...input,brandKitId:id} : input);
  }
  return <><Button type="button" variant="primary" onClick={() => { setOpen(true); dialog.current.showModal(); }}>Export MP4</Button>
    <dialog aria-label="Export MP4" ref={dialog} onClose={() => setOpen(false)} onCancel={event => { if (busy) event.preventDefault(); }}
      onKeyDown={event => event.stopPropagation()}>
      <h2>Export MP4</h2>
      <fieldset disabled={!draft || busy}>
        <label>Short edge <AnimatedSelect aria-label="Short edge" value={String(edge)} onValueChange={val => settings(Number(val),aspect,edl.fps)} options={[{value:'720',label:'720'},{value:'1080',label:'1080'}]} /></label>
        <label>Aspect ratio <AnimatedSelect aria-label="Aspect ratio" value={aspect} onValueChange={val => settings(edge,val,edl.fps)} options={[{value:'9:16',label:'9:16'},{value:'1:1',label:'1:1'},{value:'16:9',label:'16:9'}]} /></label>
        <label>FPS <AnimatedSelect aria-label="FPS" value={String(edl.fps)} onValueChange={val => settings(edge,aspect,Number(val))} options={[{value:'24',label:'24'},{value:'30',label:'30'}]} /></label>
        <label><input type="checkbox" checked={Boolean(edl.captions && edl.captions.enabled !== false)}
          onChange={event => edl.captions
            ? ui.change({ ...edl, captions: { ...edl.captions, enabled: event.target.checked } })
            : caption.selectTranscript()} />Burn captions</label>
        <label>Watermark <AnimatedSelect aria-label="Watermark" value={edl.watermarkKitId ?? ''} onValueChange={setWatermark} options={[
          { value: '', label: 'Off' },
          ...(edl.watermarkKitId && !kits.some(kit => kit.id === edl.watermarkKitId && kit.hasLogo)
            ? [{ value: edl.watermarkKitId, label: 'Saved kit unavailable' }]
            : []),
          ...kits.filter(kit => kit.hasLogo).map(kit => ({ value: kit.id, label: kit.name })),
        ]} /></label>
        <label>Brand template <AnimatedSelect aria-label="Brand template" value={edl.brandKitId ?? ''} onValueChange={setBrandTemplate} options={[
          { value: '', label: 'Off' },
          ...(edl.brandKitId && !kits.some(kit => kit.id === edl.brandKitId)
            ? [{ value: edl.brandKitId, label: 'Saved kit unavailable' }]
            : []),
          ...kits.map(kit => ({ value: kit.id, label: kit.name })),
        ]} /></label>
        {kitError && <p role="alert">{kitError}</p>}
      </fieldset>
      {draft && ui.editRevision == null && <p>Save this older draft once to enable export. <Button type="button" variant="secondary"
        disabled={ui.dirty || ui.saveStatus !== 'idle'} onClick={() => store.setState({dirty:true})}>Save draft</Button></p>}
      {draft && <><p>Revision {ui.revision} · {ui.dirty ? 'Unsaved changes' : ui.saveStatus === 'idle' ? 'Saved' : ui.saveStatus}</p>
        {needsRenderWarning(edl) && <p>Editable in timeline. Not yet renderable.</p>}
        <Button type="button" variant="primary" disabled={busy || caption.loading || !exportableRevision(ui) || needsRenderWarning(edl) ||
          (edl.captions && edl.captions.enabled !== false && !caption.matched)} onClick={() => act('start')}>Start export</Button></>}
      {draft && row?.stage === 'cancelled' && <p role="status">{row.stageLabel || 'Export cancelled'}</p>}
      {row && row.status !== 'draft' && <>
        <p role="status">{row.canRetry ? 'Render failed' :
          row.stageLabel || (row.status === 'approved' ? 'Accepted · awaiting dispatch' : row.status)} {row.status === 'rendering' && row.percentAvailable !== false && row.percent != null && row.percent+'%'}</p>
        {row.renderRevision != null && ['approved', 'rendering', 'cancelling'].includes(row.status) && !row.canRetry && (
          <Button type="button" variant="danger" disabled={busy || row.status === 'cancelling'} onClick={() => act('cancel')}>
            {row.status === 'cancelling' ? 'Cancelling export…' : 'Cancel export'}
          </Button>
        )}
      </>}
      {row?.error && <p role="alert">{row.error}</p>}
      {row?.status === 'ready' && <Button type="button" variant="primary" disabled={busy} onClick={() => act('download')}>Download MP4</Button>}
      {onReEdit && ['ready', 'rejected'].includes(row?.status) && (
        <Button type="button" variant="secondary" disabled={busy || reEditing} onClick={() => { dialog.current.close(); void onReEdit(); }}>
          {reEditing ? 'Creating draft…' : 'Re-edit as draft'}
        </Button>
      )}
      {(error || caption.error) && <p role="alert">{error || caption.error}</p>}
      <Button type="button" variant="secondary" disabled={busy} onClick={() => dialog.current.close()}>Close</Button>
    </dialog></>;
}
