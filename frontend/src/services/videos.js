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

export function getVideoUsage(token, videoId, signal) {
  return api(`/api/videos/${encodeURIComponent(videoId)}/usage`, token, { signal });
}

export async function fetchVideoThumbnailBlobUrl(token, videoId, signal) {
  const response = await fetch(new URL(`/api/videos/${encodeURIComponent(videoId)}/thumbnail`, baseUrl), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'include',
    signal,
  });
  if (response.status === 404 || response.status === 204) return null;
  if (!response.ok) throw new Error(`Thumbnail request failed (${response.status})`);
  const blob = await response.blob();
  return URL.createObjectURL(blob);
}

export function uploadVideo(token, fields, file) {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) if (value) body.append(key, value);
  body.append('video', file);
  return api('/api/videos', token, { method: 'POST', body });
}

export function uploadVideoWithProgress(token, fields, file, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const body = new FormData();
    for (const [key, value] of Object.entries(fields || {})) {
      if (value) body.append(key, value);
    }
    body.append('video', file);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', new URL('/api/videos', baseUrl).toString(), true);
    xhr.withCredentials = true;
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    const cleanup = () => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      xhr.abort();
      cleanup();
      reject(new DOMException('Upload aborted', 'AbortError'));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    xhr.upload.onprogress = (event) => {
      if (typeof onProgress === 'function' && event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      cleanup();
      let parsed;
      try { parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null; } catch { parsed = null; }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve(parsed);
        return;
      }
      reject(new Error(parsed?.error?.message || `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error('Network error during video upload'));
    };
    xhr.send(body);
  });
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
