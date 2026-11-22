import { useState } from 'react';
import { Link } from 'react-router-dom';
import PublishChecklist, { readChecklist } from '../../components/social/PublishChecklist.jsx';
import PlannerCalendar from '../../components/planner/PlannerCalendar.jsx';
import { plannerDays, usePlanner } from '../../hooks/usePlanner.js';
import { postTimes } from '../../services/social.js';
import { login } from '../../services/videos.js';

export function plannerUpload(fields,shortId) {
  const time = new Date(fields.get('uploadAt'));
  if (!Number.isFinite(+time)) return null;
  return {shortId,uploadAt:time.toISOString(),
    accountId:fields.get('account'),title:fields.get('title'),description:fields.get('description'),
    hashtags:[],checklist:readChecklist(fields),madeForKids:fields.get('madeForKids')==='yes',
    synthetic:fields.has('synthetic'),paidPromotion:fields.has('paidPromotion')};
}

export default function PlannerPage() {
  const [token,setToken] = useState('');
  const [error,setError] = useState('');
  return <main className="mx-auto grid max-w-6xl gap-4 px-6 py-10">
    <header><h1>Content Planner</h1><Link to="/social-hub">Social Hub</Link></header>
    {token ? <Planner token={token} /> : <form onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      try { setToken((await login(form.get('email'),form.get('password'))).accessToken); }
      catch (reason) { setError(reason.message); }
    }}>
      <label>Email <input name="email" type="email" required /></label>
      <label>Password <input name="password" type="password" required /></label><button>Sign in</button>
      {error && <p role="alert">{error}</p>}
    </form>}
  </main>;
}

function Planner({token}) {
  const [anchor,setAnchor] = useState(()=>new Date());
  const [mode,setMode] = useState('month');
  const [page,setPage] = useState(0);
  const [selection,select] = useState(null);
  const days = plannerDays(anchor,mode);
  const {shorts,accounts,calendar,attribution,schedule} = usePlanner(token,days,page,selection?.short.id);
  const rows = shorts.data?.shorts ?? [];
  const posts = calendar.data?.posts ?? [];
  function choose(id,day) {
    const short = rows.find(row=>row.id===id && row.status==='ready');
    if (!short) return;
    schedule.reset();
    const date = day && [day.getFullYear(),day.getMonth()+1,day.getDate()]
      .map(part=>String(part).padStart(2,'0')).join('-');
    select({short,time:date ? date+'T09:00' : ''});
  }
  function shift(direction) {
    setPage(0);
    setAnchor(mode==='month' ? new Date(anchor.getFullYear(),anchor.getMonth()+direction,1) :
      new Date(anchor.getFullYear(),anchor.getMonth(),anchor.getDate()+7*direction));
  }
  return <>
    <section aria-label="Calendar">
      <button onClick={()=>shift(-1)}>Previous {mode}</button>
      <button onClick={()=>shift(1)}>Next {mode}</button>
      {['month','week'].map(value=><button key={value} aria-pressed={mode===value}
        onClick={()=>{setMode(value);setPage(0);}}>{value==='month' ? 'Month' : 'Week'}</button>)}
      <h2>{mode==='month' ? anchor.toLocaleDateString(undefined,{month:'long',year:'numeric'}) :
        days[0].toLocaleDateString()+' – '+days.at(-1).toLocaleDateString()}</h2>
      <PlannerCalendar days={days} posts={posts} onDropShort={choose} />
    </section>
    <section><h2>Drafts</h2>
      {rows.filter(short=>short.status==='draft').map(short=><p key={short.id}>{short.title}</p>)}
    </section>
    <section><h2>Approved and ready Shorts</h2>
      {rows.filter(short=>['approved','rendering','ready'].includes(short.status)).map(short=>
        <p key={short.id} draggable={short.status==='ready'} onDragStart={event=>event.dataTransfer.setData('text/plain',short.id)}>
          {short.title} · {short.status} {short.status==='ready' &&
          <button onClick={()=>choose(short.id)}>Schedule {short.title}</button>}</p>)}
    </section>
    {selection && <form key={selection.short.id+selection.time} onSubmit={event=>{
      event.preventDefault();
      const payload = plannerUpload(new FormData(event.currentTarget),selection.short.id);
      if (payload) schedule.mutate(payload);
    }}>
      <h2>Schedule private upload · {selection.short.title}</h2>
      <p>Source attribution: {attribution.data?.attribution || (attribution.isPending ? 'Checking…' : 'None recorded')}</p>
      <fieldset disabled={!attribution.data || schedule.isPending}>
        <label>Private upload time (local time) <input name="uploadAt" type="datetime-local" defaultValue={selection.time} required /></label>
        <label>YouTube channel <select name="account" required><option value="">Choose a channel</option>
          {accounts.data?.accounts.filter(account=>account.status==='connected').map(account=>
            <option key={account.id} value={account.id}>{account.displayName}</option>)}</select></label>
        <label>Title <input name="title" defaultValue={selection.short.title} required maxLength={100} /></label>
        <label>Description <textarea name="description" maxLength={5000} /></label>
        <label>Made for kids <select name="madeForKids" required><option value="">Choose audience</option>
          <option value="yes">Yes</option><option value="no">No</option></select></label>
        <label><input type="checkbox" name="synthetic" />Contains altered or synthetic content requiring disclosure</label>
        <label><input type="checkbox" name="paidPromotion" />Contains paid promotion</label>
        <PublishChecklist /><button>Confirm private upload schedule</button>
      </fieldset>
      {schedule.isSuccess && <p role="status">Private upload scheduled for {new Date(schedule.data.post.uploadAt).toLocaleString()}.</p>}
    </form>}
    <section><h2>Scheduling history for this calendar range</h2>
      {calendar.isPending && <p role="status">Loading schedule…</p>}
      {calendar.isSuccess && !posts.length && <p>No scheduled Posts in this range.</p>}
      {posts.map(post=><article key={post.id}><h3>{post.title} · {post.status}</h3>
        {postTimes(post).map(({label,time})=><p key={label}>{label}: <time dateTime={time}>{new Date(time).toLocaleString()}</time></p>)}
        {post.attribution && <p>{post.attribution}</p>}
        {post.error && <p>{post.error==='PRIVATE_UPLOAD_INTENT_REQUIRED' ?
          'Upload refused because the saved intent did not authorize a private upload.' : post.error}</p>}
      </article>)}
      {page>0 && <button onClick={()=>setPage(page-1)}>Previous history page</button>}
      {calendar.data?.hasMore && <button onClick={()=>setPage(page+1)}>Next history page</button>}
    </section>
    {[shorts,accounts,calendar,attribution,schedule].map((query,index)=>query.error &&
      <p key={index} role="alert">{query.error.message}</p>)}
  </>;
}
