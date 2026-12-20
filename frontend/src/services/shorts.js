const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

async function request(path, token, { method, body, signal, file, text } = {}) {
  const response = await fetch(new URL('/api/' + path, origin), {
    method: method || (body ? 'POST' : 'GET'),
    signal,
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw Object.assign(new Error(result?.error?.message ?? 'Short request failed (' + response.status + ')'), { status: response.status, code: result?.error?.code });
  }
  if (file) return response.blob();
  if (text) return response.text();
  return response.json();
}

export const shortsApi = {
  remove: (token, id) => request('shorts/' + encodeURIComponent(id), token, { method: 'DELETE' }),
  storage: (token, signal) => request('storage', token, { signal }),
  exportCopy: (token, id) => request('shorts/' + encodeURIComponent(id) + '/export-copy', token, { body: {} }),
  list: (token, signal) => request('shorts', token, { signal }),
  manual: (token, id) => request('videos/' + encodeURIComponent(id) + '/manual-draft', token, { body: {} }),
  create: (token, moment, layout) => request('moments/' + encodeURIComponent(moment) + '/shorts', token, { body: { layout } }),
  action: (token, short, action) => request('shorts/' + encodeURIComponent(short.id) + '/' + action, token,
    { body: { delivery: short.delivery } }),
  file: (token, id, signal) => request('shorts/' + encodeURIComponent(id) + '/file', token, { signal, file: true }),
  captions: (token, id, signal) => request('shorts/' + encodeURIComponent(id) + '/captions', token, { signal }),
  captionsSrt: (token, id, signal) => request('shorts/' + encodeURIComponent(id) + '/captions.srt', token, { signal, text: true }),
  customize: (token, id, body) => request('shorts/' + encodeURIComponent(id) + '/customize', token, { method: 'PATCH', body }),
  batchAction: (token, body) => request('shorts/batch-action', token, { method: 'POST', body }),
};

export function shortActions(short) {
  if (short.status === 'draft') return ['approve', 'reject'];
  if (short.status === 'approved') return short.canRetry ? ['retry', 'reject'] : ['reject'];
  return [];
}
