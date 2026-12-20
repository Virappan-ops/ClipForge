import {useEffect,useRef} from 'react';
import {useSession} from '../../services/session.js';
import {Icon} from './Identity.jsx';

const origin=import.meta.env.VITE_API_BASE_URL||'http://localhost:4000';
const limit=384*1024;

// Decode only a bounded initial range of visible, owner-authorized media.
// Missing or non-fast-start MP4s retain the icon. Never fetch the entire file as a fallback.
export function MediaFrame({id,kind='video',enabled=true}){
  const canvas=useRef(null);
  const token=useSession(s=>s.token);
  useEffect(()=>{
    const surface=canvas.current;
    surface.hidden=true;
    if(!token||!id||!enabled)return;
    const abort=new AbortController();
    const media=document.createElement('video');
    let url;
    function release(){media.onloadeddata=null;media.onerror=null;media.removeAttribute('src');media.load();if(url){URL.revokeObjectURL(url);url=null}}
    async function load(){
      const resource=kind==='short'?'shorts/'+encodeURIComponent(id)+'/file':'videos/'+encodeURIComponent(id)+'/stream';
      const response=await fetch(new URL('/api/'+resource,origin),{headers:{Authorization:'Bearer '+token,Range:'bytes=0-'+(limit-1)},signal:abort.signal,redirect:'error'});
      const length=Number(response.headers.get('Content-Length'));
      if(response.status!==206||!(length>0&&length<=limit)){await response.body?.cancel();return}
      const blob=await response.blob();
      if(abort.signal.aborted||blob.size!==length)return;
      media.muted=true;media.preload='auto';
      media.onloadeddata=()=>{
        if(media.videoWidth&&media.videoHeight){surface.width=192;surface.height=Math.max(1,Math.min(480,Math.round(192*media.videoHeight/media.videoWidth)));surface.getContext('2d').drawImage(media,0,0,surface.width,surface.height);surface.hidden=false}
        release();
      };
      media.onerror=release;url=URL.createObjectURL(blob);media.src=url;
    }
    const observer=new IntersectionObserver(entries=>{if(entries.some(e=>e.isIntersecting)){observer.disconnect();void load().catch(()=>{})}});
    observer.observe(surface.parentElement);
    return ()=>{observer.disconnect();abort.abort();release()};
  },[token,id,kind,enabled]);
  return <span className="media-frame"><Icon name={kind==='short'?'shorts':'videos'}/><canvas ref={canvas} hidden aria-hidden="true"/></span>
}
