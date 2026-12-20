import {Icon} from '../ui/Identity.jsx';
const icons={Analysis:'health','Source preview':'videos','Select a video':'layers',Scenes:'shorts',Transcript:'menu','Hype curve':'analytics',Moments:'ai-studio'};
export default function Panel({title,error,retry,loading,empty,children}){
  return <section className="discovery-panel" aria-label={title}><header><Icon name={icons[title]||'videos'}/><h2>{title}</h2></header><div className="panel-content">
  {error&&<div role="alert" className="form-error">{error.message} {retry&&<button onClick={retry}>Retry</button>}</div>}
  {loading&&<p role="status">Loading {title.toLowerCase()}…</p>}{!error&&!loading&&empty&&<p className="panel-note">{empty}</p>}{children}</div></section>;
}
