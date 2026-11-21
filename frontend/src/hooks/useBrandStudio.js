import { useEffect, useRef, useState } from 'react';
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

export function useBrandStudio(token,loadLogo,loadProxy) {
  const {kits,setKits,error:kitError} = useBrandKits(token);
  const [kitId,setKitId] = useState('');
  const [videoId,setVideoId] = useState('');
  const [videos,setVideos] = useState([]);
  const [templates,setTemplates] = useState([]);
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const [thumbnail,setThumbnail] = useState('');
  const [logoRevision,setLogoRevision] = useState(0);
  const operation = useRef(null);
  const thumbUrl = useRef(null);
  const kit = kits.find(item => item.id === kitId);

  useEffect(() => {
    if (!token) return;
    const abort = new AbortController();
    Promise.all([listVideos(token,{},abort.signal),brandApi(token,abort.signal).templates()]).then(([list,options]) => {
      if (!abort.signal.aborted) { setVideos(list.videos); setTemplates(options.templates); }
    }).catch(reason => { if (!abort.signal.aborted) setError(reason.message); });
    return () => abort.abort();
  },[token]);
  useEffect(() => () => {
    operation.current?.abort();
    if (thumbUrl.current) URL.revokeObjectURL(thumbUrl.current);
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
      } else if (kind === 'remove') {
        await api.remove(kitId);
        if (!abort.signal.aborted) { setKits(items => items.filter(item => item.id !== kitId)); setKitId(''); }
      } else {
        const {kit:updated} = await (kind === 'upload' ? api.upload(kitId,data) : api.save(kitId,data));
        if (abort.signal.aborted) return;
        setKits(items => [...items.filter(item => item.id !== updated.id),updated]);
        setKitId(updated.id);
        if (kind === 'upload') setLogoRevision(value => value+1);
      }
    } catch (reason) { if (!abort.signal.aborted) setError(reason.message); }
    finally { if (!abort.signal.aborted) setBusy(false); }
  }
  return {kits,kit,kitId,setKitId,videos,videoId,setVideoId,templates,logo,proxy,thumbnail,
    busy,error:error || kitError,act};
}

export const loadBrandLogo = (token,key,signal) => brandApi(token,signal).logo(key.split(':')[0]);
export const loadBrandProxy = (token,id,signal) => aiStudioApi.proxy(id,token,signal);
