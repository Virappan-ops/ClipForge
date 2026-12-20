import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { editApi, exportableRevision } from '../services/edits.js';
import { eventStream, eventTicket } from '../services/dashboard.js';

export function useEditorExport(store, id, token) {
  const queryClient = useQueryClient();
  const [row, setRow] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const controller = useRef(null);
  const downloadUrl = useRef(null);
  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    let stream, timer;
    const api = editApi(id, token, abort.signal);
    function receive(state) {
      if (abort.signal.aborted) return;
      setRow(state);
      store.setState({ shortStatus: state.status });
    }
    async function poll() {
      try { receive(await api.status()); } catch (e) { if (!abort.signal.aborted) setError(e.message); }
      if (!abort.signal.aborted) timer = setTimeout(poll, 2000);
    }
    function fallback() {
      stream?.close();
      if (!timer && !abort.signal.aborted) timer = setTimeout(poll, 0);
    }
    async function monitor() {
      try {
        receive(await api.status());
        const { ticket } = await eventTicket(token);
        if (abort.signal.aborted) return;
        stream = eventStream(ticket, id);
        stream.addEventListener('render', event => receive(JSON.parse(event.data)));
        stream.addEventListener('unavailable', fallback);
        stream.onerror = fallback;
      } catch { fallback(); }
    }
    void monitor();
    return () => {
      abort.abort(); clearTimeout(timer); stream?.close();
      if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
    };
  }, [id, store, token]);

  async function act(action) {
    const signal = controller.current.signal;
    setBusy(true); setError('');
    try {
      const api = editApi(id, token, signal);
      if (action === 'download') {
        const blob = await api.download(row.shortId);
        signal.throwIfAborted();
        if (downloadUrl.current) URL.revokeObjectURL(downloadUrl.current);
        const link = document.createElement('a');
        downloadUrl.current = URL.createObjectURL(blob);
        link.href = downloadUrl.current; link.download = 'clipforge-export.mp4'; link.click();
      } else if (action === 'cancel') {
        const result = await api.cancel(row.delivery);
        if (!signal.aborted) {
          setRow(result);
          store.setState({ shortStatus: result.status });
          void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
        }
      } else {
        const revision = exportableRevision(store.getState());
        if (!revision) throw new Error('Save the draft before exporting');
        const result = await api.start(revision);
        if (!signal.aborted) {
          setRow(result);
          store.setState({ shortStatus: result.status });
          void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
        }
      }
    } catch (e) { if (!signal.aborted) setError(e.message); }
    finally { if (!signal.aborted) setBusy(false); }
  }
  return { row, busy, error, act };
}
