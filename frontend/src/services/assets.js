const baseUrl = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

async function requestJson(path, token, options = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options.headers },
    credentials: 'include',
    redirect: 'error',
  });
  if (response.status === 204) return null;
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error(payload?.error?.message || `Asset request failed (${response.status})`);
    err.status = response.status;
    err.code = payload?.error?.code;
    err.details = payload?.error?.details;
    throw err;
  }
  return payload;
}

export function listAudioAssets(token, optionsOrSignal) {
  const isSignal = optionsOrSignal && typeof optionsOrSignal.aborted === 'boolean';
  const signal = isSignal ? optionsOrSignal : optionsOrSignal?.signal;
  const includeHidden = !isSignal && Boolean(optionsOrSignal?.includeHidden);
  const query = includeHidden ? '?includeHidden=1' : '';
  return requestJson(`/api/assets${query}`, token, { signal });
}

export function uploadAudioAsset(token, { title, kind = 'audio' }, file, signal) {
  const body = new FormData();
  if (title) body.append('title', title);
  if (kind) body.append('kind', kind);
  body.append('audio', file);
  return requestJson('/api/assets/audio', token, { method: 'POST', body, signal });
}

export function hideAudioAsset(token, id, signal) {
  return requestJson(`/api/assets/${encodeURIComponent(id)}/hide`, token, { method: 'POST', body: JSON.stringify({}), headers: { 'Content-Type': 'application/json' }, signal });
}

export function restoreAudioAsset(token, id, signal) {
  return requestJson(`/api/assets/${encodeURIComponent(id)}/restore`, token, { method: 'POST', body: JSON.stringify({}), headers: { 'Content-Type': 'application/json' }, signal });
}

export function deleteAudioAsset(token, id, signal) {
  return requestJson(`/api/assets/${encodeURIComponent(id)}`, token, { method: 'DELETE', signal });
}
