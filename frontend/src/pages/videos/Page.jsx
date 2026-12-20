import {useState} from 'react';
import { Link,useSearchParams } from 'react-router-dom';
import {toast} from 'sonner';
import { useVideos } from '../../hooks/useVideos.js';
import { useBackgroundTasks } from '../../hooks/useBackgroundTasks.js';
import {Icon} from '../../components/ui/Identity.jsx';
import {Confirm,Menu,MenuItem} from '../../components/ui/Controls.jsx';
import {Button} from '../../components/ui/Surfaces.jsx';
import {Loading} from '../../components/ui/Feedback.jsx';
import {Status,Empty,ProjectLink,RequestError,dateLabel} from '../../components/ui/StudioData.jsx';
import {IngestChips,formatElapsed} from '../../components/ui/IngestChips.jsx';
import LibraryFilters from './LibraryFilters.jsx';
import UploadPanel from './UploadPanel.jsx';

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const total = Math.round(sec);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return mins > 0 ? `${mins}m ${String(rem).padStart(2, '0')}s` : `${sec.toFixed(1)}s`;
}

export default function VideoLibraryPage(){
  const {filters,setFilters,videos,upload,remove,importConfig,urlImport}=useVideos();
  const backgroundTasks=useBackgroundTasks();
  const ingestTasks=(backgroundTasks.data?.tasks||[]).filter(t=>t.kind==='ingest'&&t.stage!=='completed');
  const ingestByVideo=new Map(ingestTasks.filter(t=>t.videoId).map(t=>[String(t.videoId),t]));
  const [params,setParams]=useSearchParams();
  const [selected,select]=useState(null);
  function setUpload(open){setParams(previous=>{const next=new URLSearchParams(previous);if(open)next.set('upload','1');else next.delete('upload');return next},{replace:true})}
  const data=videos.data;
  const filtered=Object.entries(filters).some(([k,v])=>!['page','limit'].includes(k)&&v);
  return <main className="studio-page library-view"><header className="studio-heading"><div><h1>Video Library</h1><p>Upload long videos, track processing readiness, and start AI Shorts generation.</p></div><UploadPanel open={params.get('upload')==='1'} onOpenChange={setUpload} {...{upload,urlImport,importConfig}}/></header>
    {ingestTasks.length>0&&<section className="studio-panel cf-inline-tasks mb-4" aria-label="Active ingest jobs"><header><div className="library-count"><Icon name="layers" size={16}/><h2>Ingest Tasks</h2><span>{ingestTasks.length}</span></div></header><ul className="cf-inline-tasks-list">{ingestTasks.map(task=>{const elapsed=formatElapsed(task.updatedAt);return <li key={task.id}><div><strong>{task.title}</strong><small>{[task.detail,task.stageLabel,task.error||task.waitingReason,elapsed].filter(Boolean).join(' · ')}</small></div><Status value={task.status}/></li>})}</ul></section>}
    <section className="studio-panel library-panel" aria-label="Videos"><header><div className="library-count"><Icon name="videos" size={16}/><h2>Source footage</h2>{data&&<span>{data.total}</span>}</div>{data&&<small className="font-mono">{(data.storageBytes/1048576).toFixed(1)} MiB stored</small>}</header>
    <LibraryFilters {...{filters,setFilters}}/><RequestError query={videos}/>{remove.error&&<p className="studio-error" role="alert">{remove.error.message}</p>}
    {videos.isPending&&<Loading/>}{data?.videos.length>0&&<div className="library-table-wrap"><table className="library-table"><caption className="sr-only">Source footage, newest first</caption><thead><tr>{['Video','Duration','Processing','AI & Shorts','Added','Actions'].map(label=><th scope="col" key={label}>{label==='Actions'?<span className="sr-only">{label}</span>:label}</th>)}</tr></thead><tbody>{data.videos.map(video=>{
      const readyForAi = Boolean(video.proxyPath && video.audioPath && video.status !== 'deleting');
      const task = ingestByVideo.get(String(video._id)) || null;
      const aiLabel = video.latestAnalysisStatus ? `AI: ${video.latestAnalysisStatus}` : 'Not analyzed';
      const hasShorts = (video.shortsCount ?? 0) > 0;
      const actionReason = video.status === 'deleting' ? 'Deleting video' : !readyForAi ? 'Waiting for proxy and audio' : null;
      return <tr key={video._id}><td><ProjectLink video={video}/><small>{[video.game,video.creatorName].filter(Boolean).join(' · ')}</small></td><td>{formatDuration(video.meta?.duration)}</td><td><IngestChips video={video} task={task}/></td><td><div className="grid gap-1 text-xs"><span>{aiLabel}</span>{hasShorts&&<Link className="underline" to={'/shorts?videoId='+encodeURIComponent(video._id)}>{video.shortsCount} Short{video.shortsCount===1?'':'s'}{video.readyShortsCount?` (${video.readyShortsCount} ready)`:''}</Link>}</div></td><td>{dateLabel(video.createdAt)}</td><td><div className="grid justify-items-end gap-1"><div className="flex items-center justify-end gap-2 whitespace-nowrap"><Link className={readyForAi?'cf-button whitespace-nowrap':'cf-button secondary whitespace-nowrap'} to={'/ai-studio/'+encodeURIComponent(video._id)}>{readyForAi?(video.latestAnalysisStatus==='completed'?'Review / Generate':'Start AI Generation'):'View Status'}</Link><Menu trigger={<Button type="button" variant="icon" aria-label={'Actions for '+video.title}><Icon name="more"/></Button>}><MenuItem asChild><Link to={'/ai-studio/'+encodeURIComponent(video._id)}><Icon name="ai-studio"/>Open in AI Studio</Link></MenuItem>{hasShorts&&<MenuItem asChild><Link to={'/shorts?videoId='+encodeURIComponent(video._id)}><Icon name="shorts"/>View generated Shorts</Link></MenuItem>}<MenuItem disabled={remove.isPending} onSelect={()=>select(video)}><Icon name="trash"/>Delete video</MenuItem></Menu></div>{actionReason&&<small>{actionReason}</small>}</div></td></tr>;
    })}</tbody></table></div>}
    {data?.videos.length===0&&<Empty icon="videos" title={filtered?'No matching videos':'Your library is empty'}>{filtered?<Button type="button" variant="secondary" onClick={()=>setFilters({page:1,limit:filters.limit})}>Reset search and filters</Button>:<Button type="button" variant="primary" onClick={()=>setUpload(true)}>Add your first video</Button>}</Empty>}
    {data&&<footer className="library-pager"><small>Page {filters.page} of {Math.max(1,Math.ceil(data.total/filters.limit))}</small><div><Button type="button" variant="secondary" disabled={filters.page<=1} onClick={()=>setFilters({...filters,page:filters.page-1})}>Previous</Button><Button type="button" variant="secondary" disabled={filters.page*filters.limit>=data.total} onClick={()=>setFilters({...filters,page:filters.page+1})}>Next</Button></div></footer>}</section>
    <Confirm open={!!selected} onOpenChange={open=>{if(!open)select(null)}} title="Delete video?" description={'Delete “'+(selected?.title||'')+'” and its generated media?'} action="Delete video" onConfirm={()=>{if(selected)remove.mutate(selected._id,{onSuccess:()=>{toast.success('Video deleted');if(data?.videos.length===1&&filters.page>1)setFilters({...filters,page:filters.page-1})}})}}/></main>;
}
