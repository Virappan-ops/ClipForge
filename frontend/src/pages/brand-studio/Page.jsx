import { useCallback, useState } from 'react';
import { login } from '../../services/videos.js';
import BrandKitForm from '../../components/brand/BrandKitForm.jsx';
import ThumbnailForm from '../../components/brand/ThumbnailForm.jsx';
import { loadBrandLogo, loadBrandProxy, useBrandStudio } from '../../hooks/useBrandStudio.js';

export default function BrandStudioPage() {
  const [token,setToken] = useState('');
  const [error,setError] = useState('');
  if (token) return <Studio token={token} />;
  return <main><h1>Brand Studio</h1><form onSubmit={async event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    try { setToken((await login(fields.get('email'),fields.get('password'))).accessToken); }
    catch (reason) { setError(reason.message); }
  }}>
    <label>Email <input name="email" type="email" required /></label>
    <label>Password <input name="password" type="password" required /></label>
    <button>Sign in</button>
  </form>{error && <p role="alert">{error}</p>}</main>;
}

function Studio({token}) {
  const loadLogo = useCallback((key,signal) => loadBrandLogo(token,key,signal),[token]);
  const loadProxy = useCallback((id,signal) => loadBrandProxy(token,id,signal),[token]);
  const studio = useBrandStudio(token,loadLogo,loadProxy);
  return <main className="editor-page"><h1>Brand Studio</h1>
    {studio.error && <p role="alert">{studio.error}</p>}
    {studio.busy && <p role="status">Working…</p>}
    <BrandKitForm studio={studio} />
    <ThumbnailForm studio={studio} />
  </main>;
}
