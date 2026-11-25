import { useState } from 'react';
import { useVideos } from '../../hooks/useVideos.js';
import { UrlImportForm } from '../../components/UrlImportForm.jsx';

export default function VideoLibraryPage() {
  const { token, filters, setFilters, videos, signIn, upload, remove, importConfig, urlImport } = useVideos();
  const [file, setFile] = useState(null);
  const [form, setForm] = useState({ title: '', game: 'gta6', creatorName: '', type: 'self-recorded', evidenceNote: '' });
  const change = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const filter = (key, value) => setFilters((current) => ({ ...current, page: 1, [key]: value }));
  return (
    <main className="mx-auto max-w-5xl px-6 py-10">
      <h1 className="text-3xl font-semibold">Video Library</h1>
      {!token && <form className="mt-6 flex gap-2" onSubmit={(event) => {
        event.preventDefault(); const data = new FormData(event.currentTarget);
        signIn.mutate({ email: data.get('email'), password: data.get('password') });
      }}>
        <label>Email <input name="email" type="email" required /></label>
        <label>Password <input name="password" type="password" required /></label>
        <button type="submit">Sign in</button>
      </form>}
      {signIn.error && <p role="alert">{signIn.error.message}</p>}
      {token && <>
        <form className="mt-8 grid gap-3" onSubmit={(event) => {
          event.preventDefault(); if (file) upload.mutate({ fields: form, file });
        }}>
          <h2 className="text-xl">Upload video</h2>
          <label>Video <input type="file" accept=".mp4,.mov,.mkv,.webm" required onChange={(event) => setFile(event.target.files[0])} /></label>
          <label>Title <input value={form.title} maxLength={200} required onChange={(event) => change('title', event.target.value)} /></label>
          <label>Game <input value={form.game} maxLength={100} required onChange={(event) => change('game', event.target.value)} /></label>
          <label>Creator <input value={form.creatorName} maxLength={200} onChange={(event) => change('creatorName', event.target.value)} /></label>
          <label>Permission <select value={form.type} onChange={(event) => change('type', event.target.value)}>
            <option value="self-recorded">Self recorded</option><option value="licensed">Licensed</option>
            <option value="public-domain">Public domain</option><option value="none">None</option>
          </select></label>
          <label>Permission evidence <input value={form.evidenceNote} maxLength={2000} onChange={(event) => change('evidenceNote', event.target.value)} /></label>
          <button type="submit" disabled={upload.isPending}>Upload</button>
          {upload.error && <p role="alert">{upload.error.message}</p>}
          {upload.isSuccess && <p role="status">Video uploaded</p>}
        </form>
        <UrlImportForm config={importConfig} urlImport={urlImport} />
        <section className="mt-10" aria-label="Videos">
          <h2 className="text-xl">Videos</h2>
          <p>Storage used: {((videos.data?.storageBytes || 0) / 1048576).toFixed(1)} MB</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {['search', 'status', 'creator', 'game', 'from', 'to'].map((key) =>
              <label key={key}>{key} <input type={key === 'from' || key === 'to' ? 'date' : 'text'}
                value={filters[key] || ''} onChange={(event) => filter(key, event.target.value)} /></label>)}
          </div>
          {videos.isPending && <p role="status">Loading videos…</p>}
          {videos.error && <p role="alert">{videos.error.message}</p>}
          {remove.error && <p role="alert">{remove.error.message}</p>}
          <ul className="mt-4 grid gap-3">{videos.data?.videos.map((video) => <li key={video._id} className="rounded-lg border p-4">
            <strong>{video.title}</strong> · {video.creatorName || 'Unknown creator'} · {video.game} · <span className="status-row rounded px-2">{video.status}</span>
            <span className="ml-2">{new Date(video.createdAt).toLocaleDateString()}</span>
            <button className="ml-4 px-2" type="button" onClick={() => remove.mutate(video._id)}>Delete</button>
          </li>)}</ul>
          {videos.data?.total === 0 && <p>No videos found.</p>}
          <div className="mt-4 flex gap-2"><button type="button" disabled={filters.page <= 1} onClick={() => setFilters({ ...filters, page: filters.page - 1 })}>Previous</button>
            <span>Page {filters.page}</span><button type="button" disabled={filters.page * filters.limit >= (videos.data?.total || 0)}
              onClick={() => setFilters({ ...filters, page: filters.page + 1 })}>Next</button></div>
        </section>
      </>}
    </main>
  );
}
