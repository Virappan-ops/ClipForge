import {MediaFrame} from './MediaFrame.jsx';
import { Link } from 'react-router-dom';
import {Icon} from './Identity.jsx';
import {Reveal} from './Controls.jsx';
import {Button} from './Surfaces.jsx';
import '../../styles/studio-data.css';

export function Status({value}){
  const tone=['completed','ready','processed','available','idle','media_ready','ok'].includes(value)?'success':
    ['failed','needs_review','error','unavailable','down'].includes(value)?'error':
    ['partial','recovery_required','fallback','degraded','paused','waiting_resource','waiting_worker','busy'].includes(value)?'warning':'neutral';
  return <span className="studio-status" data-tone={tone}><i/>{value?.replaceAll('_',' ')||'Unknown'}</span>;
}
export function Empty({icon,title,children}){
  return <div className="studio-empty"><Reveal><Icon name={icon} size={24}/></Reveal><strong>{title}</strong>{children}</div>;
}
export function Panel({title,action,children}){
  return <section className="studio-panel" aria-label={title}><header><h2>{title}</h2>{action}</header>{children}</section>;
}
export function ProjectLink({video}){
  return <Link className="project-link" to={'/ai-studio/'+encodeURIComponent(video._id)}><span className="media-icon"><MediaFrame id={video._id} enabled={Boolean(video.proxyPath)||['ready','processed'].includes(video.status)}/></span><strong>{video.title}</strong></Link>;
}
export function RequestError({query}){
  return query.error&&<p className="studio-error" role="alert">{query.error.message} <Button type="button" variant="secondary" onClick={()=>query.refetch()}>Retry</Button></p>;
}
export function dateLabel(value,time=false){
  if(!value)return '—';
  const date=new Date(value);
  return Number.isFinite(date.valueOf())?date.toLocaleString(undefined,{month:'short',day:'numeric',...(time?{hour:'numeric',minute:'2-digit'}:{year:'numeric'})}):'—';
}
