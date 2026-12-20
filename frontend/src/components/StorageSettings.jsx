import { useEffect, useState } from 'react';
import { shortsApi } from '../services/shorts.js';
import { useSession } from '../services/session.js';
import { Button,Card } from './ui/Surfaces.jsx';

export default function StorageSettings() {
  const token = useSession(state => state.token);
  const [data,setData] = useState(null);
  const [shorts,setShorts] = useState([]);
  const [selected,select] = useState('');
  const [message,notify] = useState('');
  const [busy,setBusy] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const info = await shortsApi.storage(token,controller.signal);
      const ready = info.serverExport ? (await shortsApi.list(token,controller.signal)).shorts.filter(s=>s.status==='ready') : [];
      if (!controller.signal.aborted) { setData(info); setShorts(ready); select(ready[0]?.id || ''); }
    }
    load().catch(error => { if (!controller.signal.aborted) notify(error.message); });
    return () => controller.abort();
  },[token]);
  async function save() {
    setBusy(true);
    try { const {name} = await shortsApi.exportCopy(token,selected); notify('Saved copy: ' + name); }
    catch (error) { notify(error.message); }
    finally { setBusy(false); }
  }
  const mib = bytes => (bytes / 1048576).toLocaleString(undefined,{maximumFractionDigits:1}) + ' MiB';
  return <Card className="settings-card"><h2>Storage &amp; Downloads</h2>
    {data ? <><p>Recorded videos, generated media, ready renders and avatar: {mib(data.managedBytes)}</p>
      <p>Partial file accounting, not an enforced storage quota. Audio-library files, temporary/orphaned files and independent export copies are excluded.</p>
      <p>Media drive: {mib(data.freeBytes)} available of {mib(data.diskBytes)}</p>
      {data.serverExport ? shorts.length ? <><label>Ready Short <select value={selected} onChange={e=>select(e.target.value)}>
        {shorts.map(short=><option key={short.id} value={short.id}>{short.title}</option>)}</select></label>
        <Button disabled={busy} onClick={save}>Save server export copy</Button></> : <p>No ready Shorts to export.</p>
        : <p>Downloads use your browser. A deployment owner can configure a separate server export folder.</p>}</>
      : !message && <p>Loading storage…</p>}
    <p role="status">{message}</p></Card>;
}
