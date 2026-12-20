import {useState} from 'react';
import Panel from './Panel.jsx';
export default function TranscriptPanel({words,canSeek,seek,time,error,retry,loading,waiting,hasNextPage,nextPage,fetchingNext}){
  const [search,setSearch]=useState('');
  const visible=words.filter(({w})=>w.toLowerCase().includes(search.trim().toLowerCase()));
  return <Panel title="Transcript" {...{error,retry,loading}} empty={!words.length&&(waiting?'Waiting for transcription.':'No transcript words available.')}>
    {words.length>0&&<><input type="search" aria-label="Search loaded transcript words" placeholder="Search loaded words…" value={search} onChange={e=>setSearch(e.target.value)}/><div className="word-list">{visible.map(({s,e,w},i)=><button key={s+'-'+i} disabled={!canSeek} aria-current={time>=s&&time<e?'time':undefined} aria-label={'Seek to '+s.toFixed(2)+' seconds: '+w} onClick={()=>seek(s)}>{w}</button>)}{!visible.length&&<p>No matching loaded words.</p>}</div></>}
    {hasNextPage&&<button disabled={fetchingNext} onClick={nextPage}>{fetchingNext?'Loading words…':'Load more words'}</button>}</Panel>
}
