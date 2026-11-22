import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAnalytics } from '../../hooks/useAnalytics.js';
import { displayMetric, topShorts } from '../../services/analytics.js';
import { login } from '../../services/videos.js';

const publisherDate = new Intl.DateTimeFormat(undefined,{timeZone:'America/Los_Angeles',
  year:'numeric',month:'short',day:'numeric'});

export default function AnalyticsPage() {
  const [token,setToken] = useState('');
  const [error,setError] = useState('');
  const [params,setParams] = useSearchParams();
  const id = params.get('channel') ?? '';
  const {accounts,report,action} = useAnalytics(token,id);
  const run = (type,target=id)=>action.mutate({type,id:target});
  const data = report.data;
  return <main className="mx-auto grid max-w-6xl gap-4 px-6 py-10">
    <header><h1>Analytics</h1><Link to="/social-hub">Social Hub</Link></header>
    {params.get('connection') && <p role="status">{params.get('connection')==='connected'
      ? 'Analytics consent saved.' : 'Analytics consent was not saved.'}</p>}
    {!token ? <form onSubmit={async event=>{
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      try { setToken((await login(fields.get('email'),fields.get('password'))).accessToken);setError(''); }
      catch (failure) { setError(failure.message); }
    }}>
      <label>Email <input name="email" type="email" required /></label>
      <label>Password <input name="password" type="password" required /></label><button>Sign in</button>
    </form> : <>
      {accounts.isPending && <p role="status">Loading channels…</p>}
      <label>YouTube channel <select value={id} onChange={event=>{action.reset();setParams({channel:event.target.value});}}>
        <option value="">Select a channel</option>
        {accounts.data?.accounts.map(account=><option key={account.id} value={account.id}>{account.displayName}</option>)}
      </select></label>
      {accounts.isSuccess && !accounts.data.accounts.length && <p>Connect a YouTube channel in Social Hub.</p>}
      {id && report.isPending && <p role="status">Loading analytics…</p>}
      {data && <>
        <h2>{data.channel.name}</h2>
        {data.channel.enabled ? <>
          <button disabled={action.isPending} onClick={()=>{
            if (window.confirm('Delete locally stored analytics and pause future pulls? Publishing stays connected.')) run('deleteSnapshots');
          }}>Delete local analytics</button>
          <Report rows={data.rows} busy={action.isPending} refresh={post=>run('refresh',post)} />
        </> : <button disabled={action.isPending} onClick={()=>run('consent')}>Enable Analytics</button>}
      </>}
    </>}
    {action.isSuccess && action.data?.status==='queued' && <p role="status">Refresh queued.</p>}
    {[error,accounts.error?.message,report.error?.message,action.error?.message].filter(Boolean)
      .map((message,index)=><p key={index} role="alert">{message}</p>)}
  </main>;
}

function Report({rows,busy,refresh}) {
  const groups = Map.groupBy(rows,row=>row.category ?? 'Uncategorized');
  const dates = new Map();
  for (const {publishedAt} of rows) {
    if (publishedAt) {
      const day = publisherDate.format(new Date(publishedAt));
      dates.set(day,(dates.get(day) ?? 0)+1);
    }
  }
  const top = topShorts(rows);
  const reports = rows.filter(row=>row.snapshot?.availability==='available')
    .sort((a,b)=>new Date(b.snapshot.pulledAt)-new Date(a.snapshot.pulledAt));
  const latest = reports[0];
  return <>
    <section><h2>Overview</h2><p>{reports.length} Shorts with YouTube reports · Pacific reporting dates</p>
      {latest && <p>Most recent report: {latest.title} · {displayMetric(latest.snapshot.views)} views ·
        ACTUAL, YouTube · {latest.snapshot.startDate} – {latest.snapshot.endDate} Pacific
        {latest.snapshot.stale && ' · Stale'}</p>}
      <p>Viewed versus swiped away: Unavailable via API</p>
      {!rows.length && <p>No eligible YouTube videos have been recorded for this channel.</p>}</section>
    <section><h2>Top Shorts</h2>
      {!top.length && <p>No fresh, comparable reports yet.</p>}
      {top.length>0 && <p>{top[0].snapshot.startDate} – {top[0].snapshot.endDate} Pacific ·
        Last returned day {top[0].snapshot.availableThrough}</p>}
      <ol>{top.map(({id,title,snapshot})=><li key={id}>{title} · {snapshot.views} views · ACTUAL</li>)}</ol>
    </section>
    <section><h2>Publishing frequency</h2><p>ClipForge publication counts · Pacific time</p>
      {!dates.size && <p>No verified public publications.</p>}
      <ul>{[...dates].map(([day,count])=><li key={day}>{day}: {count}</li>)}</ul>
    </section>
    <section><h2>Per-Short analytics by Moment category</h2>
      {[...groups].map(([category,shorts])=><section key={category}>
        <h3>{category}</h3>
        <div className="overflow-x-auto"><table><thead><tr>
          {['Short','Views','Average duration (s)','Average viewed (%)','Subscribers gained','Report','Refresh']
            .map(label=><th key={label} scope="col">{label}</th>)}
        </tr></thead><tbody>{shorts.map(({id,title,snapshot,publication,refreshPending,error})=><tr key={id}>
          <th scope="row">{title}</th>
          {['views','avgViewDuration','avgViewPct','subsGained'].map(metric=><td key={metric}>{displayMetric(snapshot?.[metric])}</td>)}
          <td>{snapshot ? <>
            {snapshot.availability==='available' ? 'ACTUAL · YouTube' : 'Report data unavailable'}
            {' · '}{snapshot.startDate} – {snapshot.endDate} Pacific
            {snapshot.availableThrough && <> · Last returned day {snapshot.availableThrough}</>}
            {' · Pulled '}{new Date(snapshot.pulledAt).toLocaleString()}{snapshot.stale && ' · Stale'}
          </> : publication==='verified' ? 'Waiting for a report' : publication==='private' ? 'Private upload' :
            'Publication verification pending'}{error && <p role="status">{error.replaceAll('_',' ')}</p>}</td>
          <td>{publication==='verified' && <button disabled={busy||refreshPending} onClick={()=>refresh(id)}>
            {refreshPending ? 'Refresh pending' : 'Refresh'}
          </button>}</td>
        </tr>)}</tbody></table></div>
      </section>)}
    </section>
  </>;
}
