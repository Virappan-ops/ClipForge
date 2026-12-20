import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { brandApi } from '../services/brand.js';
import { aiStudioApi } from '../services/aiStudio.js';
import { listVideos } from '../services/videos.js';

export function useBrandKits(token,enabled = true) {
  const [kits,setKits] = useState([]);
  const [error,setError] = useState('');
  useEffect(() => {
    if (!token || !enabled) return;
    const abort = new AbortController();
    brandApi(token,abort.signal).list().then(data => {
      if (!abort.signal.aborted) { setKits(data.kits); setError(''); }
    }).catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    return () => abort.abort();
  },[token,enabled]);
  return {kits,setKits,error};
}

function useMedia(key,load) {
  const [src,setSrc] = useState('');
  const [error,setError] = useState('');
  useEffect(() => {
    setSrc(''); setError('');
    if (!key) return;
    const abort = new AbortController();
    let url;
    load(key,abort.signal).then(blob => {
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  },[key,load]);
  return {src,error};
}

export function useBrandStudio(token, loadLogo, loadProxy, initialRenderId = '') {
  const queryClient = useQueryClient();
  const {kits,setKits,error:kitError} = useBrandKits(token);
  const [kitId,setKitId] = useState('');
  const [videoId,setVideoId] = useState('');
  const [videos,setVideos] = useState([]);
  const [templates,setTemplates] = useState([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [thumbnail,setThumbnail] = useState('');
  const [thumbnailMeta,setThumbnailMeta] = useState(null);
  const [renders,setRenders] = useState([]);
  const [selectedRenderId, setSelectedRenderId] = useState(initialRenderId);
  const [renderError,setRenderError] = useState('');
  const [renderPreviewUrl,setRenderPreviewUrl] = useState('');
  const [logoRevision,setLogoRevision] = useState(0);
  const operation = useRef(null);
  const thumbUrl = useRef(null);
  const renderBlobUrl = useRef(null);
  const kit = kits.find(item => item.id === kitId);
  const hasActiveRenders = renders.some(r => ['approved', 'rendering'].includes(r.status) && !r.canRetry);
  const activeRender =
    (selectedRenderId && renders.find(r => String(r.id) === String(selectedRenderId))) ||
    (videoId && kitId && renders.find(r => String(r.videoId) === String(videoId) && String(r.brandKitId) === String(kitId))) ||
    (videoId && renders.find(r => String(r.videoId) === String(videoId))) ||
    renders.find(r => ['approved', 'rendering'].includes(r.status) && !r.canRetry) ||
    renders[0] ||
    null;

  useEffect(() => {
    if (initialRenderId) setSelectedRenderId(initialRenderId);
  }, [initialRenderId]);

  useEffect(() => {
    if (!token) return;
    const abort = new AbortController();
    Promise.all([
      listVideos(token,{},abort.signal),
      brandApi(token,abort.signal).templates(),
      brandApi(token,abort.signal).listRenders(),
    ]).then(([list, options, renderList]) => {
      if (!abort.signal.aborted) {
        const fetchedRenders = renderList.renders ?? [];
        setVideos(list.videos);
        setTemplates(options.templates);
        setRenders(fetchedRenders);
        setRenderError('');
        if (initialRenderId) {
          const matched = fetchedRenders.find(r => String(r.id) === String(initialRenderId));
          if (matched) {
            if (matched.videoId && list.videos.some(v => String(v._id) === String(matched.videoId))) {
              setVideoId(String(matched.videoId));
            }
            if (matched.brandKitId) {
              setKitId(String(matched.brandKitId));
            }
          }
        }
      }
    }).catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    return () => abort.abort();
  },[token, initialRenderId]);

  useEffect(() => {
    if (!token || !hasActiveRenders) return;
    const abort = new AbortController();
    const refresh = () => {
      brandApi(token, abort.signal).listRenders().then(data => {
        if (abort.signal.aborted || !data?.renders) return;
        setRenders(data.renders);
        setRenderError('');
      }).catch(reason => { if (!abort.signal.aborted) setRenderError(reason.message); });
    };
    const timer = setInterval(refresh, 2500);
    return () => { clearInterval(timer); abort.abort(); };
  }, [token, hasActiveRenders]);

  useEffect(() => {
    if (renderBlobUrl.current) { URL.revokeObjectURL(renderBlobUrl.current); renderBlobUrl.current = null; }
    setRenderPreviewUrl('');
    if (!token || activeRender?.status !== 'ready') return;
    const abort = new AbortController();
    brandApi(token, abort.signal).renderFile(activeRender.id).then(blob => {
      if (abort.signal.aborted) return;
      renderBlobUrl.current = URL.createObjectURL(blob);
      setRenderPreviewUrl(renderBlobUrl.current);
    }).catch(reason => { if (!abort.signal.aborted) setRenderError(reason.message); });
    return () => {
      abort.abort();
      if (renderBlobUrl.current) { URL.revokeObjectURL(renderBlobUrl.current); renderBlobUrl.current = null; }
    };
  }, [token, activeRender?.id, activeRender?.status]);

  useEffect(() => () => {
    operation.current?.abort();
    if (thumbUrl.current) URL.revokeObjectURL(thumbUrl.current);
    if (renderBlobUrl.current) URL.revokeObjectURL(renderBlobUrl.current);
  },[]);
  const logo = useMedia(kit?.hasLogo ? kit.id+':'+logoRevision : '',loadLogo);
  const proxy = useMedia(videoId,loadProxy);

  async function act(kind,data) {
    const abort = new AbortController();
    operation.current?.abort();
    operation.current = abort;
    const api = brandApi(token,abort.signal);
    setBusy(true); setError('');
    try {
      if (kind === 'thumbnail') {
        const image = await api.thumbnail({...data,videoId,...(kitId && {kitId})});
        abort.signal.throwIfAborted();
        if (thumbUrl.current) URL.revokeObjectURL(thumbUrl.current);
        thumbUrl.current = URL.createObjectURL(image);
        setThumbnail(thumbUrl.current);
        setThumbnailMeta({
          aspectRatio: data.aspectRatio || '9:16',
          template: data.template,
          width: data.aspectRatio === '16:9' ? 1280 : 1080,
          height: data.aspectRatio === '9:16' || !data.aspectRatio ? 1920 : data.aspectRatio === '16:9' ? 720 : 1080,
        });
      } else if (kind === 'render') {
        setRenderError('');
        const { render } = await api.startRender({ videoId, kitId: data?.kitId || kitId });
        if (!abort.signal.aborted && render) {
          setRenders(items => [render, ...items.filter(item => item.id !== render.id)]);
          setSelectedRenderId(String(render.id));
          void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
          return render;
        }
      } else if (kind === 'retryRender') {
        setRenderError('');
        const { render } = await api.retryRender(data.id);
        if (!abort.signal.aborted && render) {
          setRenders(items => [render, ...items.filter(item => item.id !== render.id)]);
          setSelectedRenderId(String(render.id));
          void queryClient.invalidateQueries({ queryKey: ['background-tasks'] });
          return render;
        }
      } else if (kind === 'downloadRender') {
        const blob = await api.renderFile(data.id, true);
        abort.signal.throwIfAborted();
        const dlUrl = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = dlUrl;
        anchor.download = `clipforge-${data.id}.mp4`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(dlUrl), 1000);
      } else if (kind === 'remove') {
        await api.remove(kitId);
        if (!abort.signal.aborted) { setKits(items => items.filter(item => item.id !== kitId)); setKitId(''); }
      } else {
        const {kit:updated} = await (kind === 'upload' ? api.upload(kitId,data) : api.save(kitId,data));
        if (abort.signal.aborted) return;
        setKits(items => [...items.filter(item => item.id !== updated.id),updated]);
        setKitId(updated.id);
        if (kind === 'upload') setLogoRevision(value => value+1);
        return updated;
      }
    } catch (reason) {
      if (!abort.signal.aborted) {
        if (['render', 'retryRender', 'downloadRender'].includes(kind)) setRenderError(reason.message);
        else setError(reason.message);
      }
    }
    finally { if (!abort.signal.aborted) setBusy(false); }
  }
  function selectRender(render) {
    if (!render) return;
    setSelectedRenderId(String(render.id));
    if (render.videoId && videos.some(v => String(v._id) === String(render.videoId))) {
      setVideoId(String(render.videoId));
    }
    if (render.brandKitId && kits.some(k => String(k.id) === String(render.brandKitId))) {
      setKitId(String(render.brandKitId));
    }
  }

  return {kits,kit,kitId,setKitId,videos,videoId,setVideoId,templates,logo,proxy,thumbnail,thumbnailMeta,
    renders,activeRender,selectedRenderId,setSelectedRenderId,selectRender,
    renderPreviewUrl,renderError,busy,error:error || kitError,act};
}

export const loadBrandLogo = (token,key,signal) => brandApi(token,signal).logo(key.split(':')[0]);
export const loadBrandProxy = (token,id,signal) => aiStudioApi.proxy(id,token,signal);
