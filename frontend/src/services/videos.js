const baseUrl = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

async function api(path, token, options = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
    credentials: 'include',
  });
  if (response.status === 204) return null;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message || `Request failed (${response.status})`);
  return body;
}

export async function login(email, password) {
  return api('/api/auth/login', null, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
}

export function listVideos(token, filters, signal) {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  return api(`/api/videos?${query}`, token, { signal });
}

export function uploadVideo(token, fields, file) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) if (value) body.append(key, value);
  body.append('video', file);
  return api('/api/videos', token, { method: 'POST', body });
}

export function urlImportConfig(token, signal) {
  return api('/api/videos/import/config', token, { signal });
}

export function importVideo(token, fields) {
  return api('/api/videos/import', token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fields),
  });
}

export function deleteVideo(token, id) {
  return api(`/api/videos/${encodeURIComponent(id)}`, token, { method: 'DELETE' });
}
