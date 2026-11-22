import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { login } from '../../services/videos.js';
import { useSocialHub } from '../../hooks/useSocialHub.js';
import PublishChecklist, { readChecklist } from '../../components/social/PublishChecklist.jsx';

export default function SocialHubPage() {
  const [token,setToken] = useState('');
  const [error,setError] = useState('');
  const [params] = useSearchParams();
  const connection = params.get('connection');
  return <main className="mx-auto grid max-w-5xl gap-4 px-6 py-10">
    <h1>Social Hub</h1><Link to="/shorts">Shorts Manager</Link> <Link to="/planner">Content Planner</Link> <Link to="/analytics">Analytics</Link>
    {connection && <p role="status">{connection==='connected' ? 'YouTube channel connected.' :
      connection==='denied' ? 'YouTube connection was declined.' : 'YouTube connection failed or expired.'}</p>}
    {error && <p role="alert">{error}</p>}
    {token ? <Hub token={token} selected={params.get('shortId') ?? ''} /> :
      <form onSubmit={async event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        try { setToken((await login(form.get('email'),form.get('password'))).accessToken); }
        catch (reason) { setError(reason.message); }
      }}>
        <label>Email <input name="email" required type="email" /></label>
        <label>Password <input name="password" required type="password" /></label>
        <button>Sign in</button>
      </form>}
  </main>;
}

function Hub({token,selected}) {
  const [shortId,setShortId] = useState(selected);
  const hub = useSocialHub(token,shortId);
  const ready = hub.shorts.find(short => short.id===shortId);
  const accounts = hub.accounts.filter(account => account.status==='connected');
  const [copyMessage,setCopyMessage] = useState('');
  const [copyPlatform,setCopyPlatform] = useState('youtube.txt');
  function submit(event,action) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const metadata = {title:form.get('title'),description:form.get('description'),
      hashtags:String(form.get('hashtags')).split(/\s+/).filter(Boolean).map(tag => tag.replace(/^#/,''))};
    if (action==='upload') {
      void hub.act('upload',{...metadata,shortId,accountId:form.get('accountId'),checklist:readChecklist(form),
        madeForKids:form.get('audienceChoice')==='yes',synthetic:form.get('synthetic')==='on',
        paidPromotion:form.get('paidPromotion')==='on'});
    } else {
      void hub.act('manifest',shortId,{...metadata,seconds:Number(form.get('seconds')),
        template:form.get('template'),thumbnailTitle:form.get('thumbnailTitle')});
    }
  }
  return <>
    {hub.error && <p role="alert">{hub.error}</p>}
    <section><h2>YouTube channels</h2><button disabled={hub.busy} onClick={() => hub.act('connect')}>Connect YouTube</button>
      {hub.accounts.map(account => <p key={account.id}>{account.displayName} · {account.status}
        {account.status==='connected' && <button disabled={hub.busy} onClick={() => hub.act('disconnect',account.id)}>Disconnect</button>}
      </p>)}
    </section>
    <label>Ready Short <select value={shortId} onChange={event => setShortId(event.target.value)}>
      <option value="">Choose a Short</option>
      {hub.shorts.map(short => <option key={short.id} value={short.id}>{short.title}</option>)}
    </select></label>
    {ready && <>
      {hub.preflight?.error && <p role="alert">{hub.preflight.error}</p>}
      {hub.preflight?.attribution && <p>{hub.preflight.attribution}</p>}
      <form key={shortId+':upload'} onSubmit={event => submit(event,'upload')}>
        <fieldset disabled={hub.busy || !accounts.length || !hub.preflight || !!hub.preflight.error}><legend>Private upload</legend>
          <label>Destination channel <select name="accountId" required><option value="">Choose a channel</option>
            {accounts.map(account => <option key={account.id} value={account.id}>{account.displayName}</option>)}</select></label>
          <Metadata title={ready.title} />
          <label>Made for kids <select name="audienceChoice" required><option value="">Choose audience</option>
            <option value="yes">Yes</option><option value="no">No</option></select></label>
          <label><input type="checkbox" name="paidPromotion" />Contains paid promotion</label>
          <label><input type="checkbox" name="synthetic" />Contains altered or synthetic content that requires disclosure</label>
          <PublishChecklist /><button>Upload privately</button>
        </fieldset>
      </form>
      <form key={shortId+':package'} onSubmit={event => submit(event,'package')}>
        <fieldset disabled={hub.busy || !hub.preflight || !!hub.preflight.error}><legend>Export package</legend><Metadata title={ready.title} />
          <label>Source frame time (seconds) <input name="seconds" type="number" min="0" step="any" defaultValue="0" required /></label>
          <label>Thumbnail headline <input name="thumbnailTitle" maxLength={38} required /></label>
          <label>Template <select name="template"><option value="clutch">Clutch</option>
            <option value="highlight">HIGHLIGHT</option><option value="versus">Versus</option></select></label>
          <button>Prepare export package</button>
        </fieldset>
      </form>
    </>}
    {hub.manifest && hub.manifest.id===shortId && <section><h2>Package files</h2>
      {hub.manifest.files.map(part => <button key={part} disabled={hub.busy} onClick={() => hub.act('file',part)}>{part}</button>)}
      <label>Platform copy <select value={copyPlatform} onChange={event => setCopyPlatform(event.target.value)}>
        {Object.keys(hub.manifest.copies).map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <textarea aria-label="Platform copy text" readOnly value={hub.manifest.copies[copyPlatform]} />
      <button onClick={async () => {
        try { await navigator.clipboard.writeText(hub.manifest.copies[copyPlatform]);setCopyMessage('Copied.'); }
        catch { setCopyMessage('Select the text to copy it manually.'); }
      }}>Copy platform text</button>
      <p role="status">{copyMessage}</p><a href="https://studio.youtube.com/" rel="noreferrer" target="_blank">Open YouTube Studio</a>
    </section>}
    <section><h2>Publishing activity</h2>
      {hub.posts.map(post => <article key={post.id} className="rounded border p-4">
        <h3>{post.title}</h3><p>{post.status.replaceAll('_',' ')} · {post.progress}%</p>
        {post.uploadAt && <p>Private upload time: <time dateTime={post.uploadAt}>{new Date(post.uploadAt).toLocaleString()}</time></p>}
        {post.scheduledAt && <p>Public release time: <time dateTime={post.scheduledAt}>{new Date(post.scheduledAt).toLocaleString()}</time></p>}
        {post.error && <p role="alert">{post.error.replaceAll('_',' ')}</p>}
        {post.remoteId && <a href={'https://studio.youtube.com/video/'+encodeURIComponent(post.remoteId)+'/edit'}
          target="_blank" rel="noreferrer">Review in YouTube Studio</a>}
        {post.canRetry && <button disabled={hub.busy} onClick={() => hub.act('retry',post.id)}>Retry private upload</button>}
        {post.canReconcile && <button disabled={hub.busy} onClick={() => hub.act('reconcile',post.id)}>Check YouTube outcome</button>}
        {post.status==='private_review' && <Visibility post={post} hub={hub} />}
      </article>)}
    </section>
  </>;
}

function Metadata({title}) {
  return <><label>Title <input name="title" defaultValue={title} maxLength={100} required /></label>
    <label>Description <textarea name="description" maxLength={5000} /></label>
    <label>Hashtags <input name="hashtags" /></label></>;
}

function Visibility({post,hub}) {
  const [action,setAction] = useState('');
  return <form onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const time = action==='schedule' && new Date(form.get('time'));
    if (time && !Number.isFinite(+time)) return;
    void hub.act('visibility',post.id,{confirm:form.get('confirm')==='on',action,checklist:readChecklist(form),
      ...(time && {publishAt:time.toISOString()})});
  }}>
    <fieldset disabled={hub.busy}><legend>Change visibility after private review</legend>
      <label>Action <select required value={action} onChange={event => setAction(event.target.value)}>
        <option value="">Choose an action</option><option value="public">Make public now</option><option value="schedule">Schedule</option>
      </select></label>
      {action==='schedule' && <label>Publish time (local time) <input name="time" type="datetime-local" required /></label>}
      <PublishChecklist /><label><input name="confirm" required type="checkbox" />Confirm this visibility change</label>
      <button>Send confirmed change</button>
    </fieldset>
  </form>;
}
