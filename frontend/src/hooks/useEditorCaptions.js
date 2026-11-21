import { useEffect, useMemo, useRef, useState } from 'react';
import { editApi } from '../services/edits.js';
import { captionCues } from '../../../shared/edl/captions.mjs';

export function useEditorCaptions(id, token, ui, store) {
  const [transcript, setTranscript] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const controller = useRef(null);
  const config = ui.edl?.captions;
  const savedSource = ui.saved?.captions?.source;
  const matched = transcript && config?.transcriptDigest === transcript.transcriptDigest && config.source === transcript.source;
  const cues = useMemo(() => matched ? captionCues(ui.edl, transcript.words) : [],
    [matched, ui.edl, transcript]);

  useEffect(() => {
    if (!id || !token || !savedSource) return;
    const abort = new AbortController();
    editApi(id, token, abort.signal).captionTranscript(false).then(data => {
      if (!abort.signal.aborted && store.getState().edl?.captions?.source === savedSource) setTranscript(data);
    }).catch(error => {
      if (!abort.signal.aborted) setError(error.message);
    });
    return () => abort.abort();
  }, [id, token, savedSource, store]);

  useEffect(() => () => controller.current?.abort(), []);

  async function selectTranscript() {
    const abort = new AbortController();
    controller.current?.abort();
    controller.current = abort;
    setError('');
    setLoading(true);
    try {
      const data = await editApi(id, token, abort.signal).captionTranscript(true);
      if (abort.signal.aborted) return;
      setTranscript(data);
      const current = store.getState();
      current.change({ ...current.edl, captions: { enabled: true, source: data.source,
        transcriptDigest: data.transcriptDigest, presetId: current.edl.captions?.presetId ?? 'classic-v1', offset: 0, wordOverrides: [] } });
    } catch (error) {
      if (!abort.signal.aborted) setError(error.message);
    } finally {
      if (!abort.signal.aborted) setLoading(false);
    }
  }

  return { cues, matched, words: matched ? transcript.words : [], loading, error, selectTranscript };
}
