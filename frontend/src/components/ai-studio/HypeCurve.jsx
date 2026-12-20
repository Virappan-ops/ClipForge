import Panel from './Panel.jsx';
export const clock=s=>Number.isFinite(s)?Math.floor(s/60)+':'+String(Math.floor(s%60)).padStart(2,'0'):'—';
export default function HypeCurve({series,duration,time,canSeek,seek,loading,error,retry,waiting}){
  const valid=series?.length>0&&duration>0;
  const points=valid?series.map((v,i)=>[((i+Math.min(i+1,duration))/2)/duration*1000,100-v*100].join(',')).join(' '):'';
  return <Panel title="Hype curve" {...{loading,error,retry}} empty={!valid&&(waiting?'Waiting for signals.':'No hype curve available.')}>{valid&&<figure><div className="hype-track">
    <svg viewBox="0 0 1000 100" preserveAspectRatio="none" role="img" aria-label="Normalized hype over time"><polygon points={'0,100 '+points+' 1000,100'}/><polyline points={points}/></svg>
    <i style={{left:Math.min(time/duration*100,100)+'%'}}/><input type="range" min="0" max={duration} step=".01" value={Math.min(time,duration)} disabled={!canSeek} aria-label="Seek hype curve" aria-valuetext={clock(time)} onChange={e=>seek(Number(e.target.value))}/></div>
    <figcaption><span>0:00</span><span>{series.length} samples · scale 0–1</span><span>{clock(duration)}</span></figcaption></figure>}</Panel>;
}
