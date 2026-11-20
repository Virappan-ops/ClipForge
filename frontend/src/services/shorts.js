const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

async function request(path, token, { body, signal, file } = {}) {
  const response = await fetch(new URL('/api/' + path, origin), {
    method: body ? 'POST' : 'GET', signal, redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.error?.message ?? 'Short request failed (' + response.status + ')');
  }
  return file ? response.blob() : response.json();
}

export const shortsApi = {
  list: (token, signal) => request('shorts', token, { signal }),
  create: (token, moment, layout) => request('moments/' + encodeURIComponent(moment) + '/shorts', token, { body: { layout } }),
  action: (token, short, action) => request('shorts/' + encodeURIComponent(short.id) + '/' + action, token,
    { body: { delivery: short.delivery } }),
  file: (token, id, signal) => request('shorts/' + encodeURIComponent(id) + '/file', token, { signal, file: true }),
};
export function shortActions(short) {
  if (short.status === 'draft') return ['approve','reject'];
  if (short.status === 'approved') return short.canRetry ? ['retry','reject'] : ['reject'];
  return [];
}

