import { shortActions } from '../../services/shorts.js';
import { Link } from 'react-router-dom';

export default function ShortCard({ short, busy, change, selected, select, file }) {
  return <article className="rounded border p-4">
    <h2 className="font-semibold">{short.title}</h2>
    {short.editId && <Link to={'/editor/' + short.editId}>Open timeline editor</Link>}
    {short.status === 'ready' && <Link to={'/social-hub?shortId='+encodeURIComponent(short.id)}>Open in Social Hub</Link>}
    <p>{short.duration.toFixed(2)} s · {short.layout} · {short.status}</p>
    {short.renderError && <p role="status">{short.renderError}</p>}
    <div className="flex gap-3">{shortActions(short).map(action =>
      <button key={action} disabled={busy} onClick={() => change({ short, action })}>
        {action[0].toUpperCase() + action.slice(1)}</button>)}
      {short.status === 'ready' && <button onClick={() => select(selected ? null : short.id)}>
        {selected ? 'Close preview' : 'Preview and download'}</button>}
    </div>
    {selected && (file.error ? <p role="alert">{file.error.message}</p> : file.url ? <>
      <video className="max-h-96" controls src={file.url} aria-label="Short preview" />
      <a href={file.url} download={short.id + '.mp4'}>Download MP4</a>
    </> : <p role="status">Loading preview…</p>)}
  </article>;
}

