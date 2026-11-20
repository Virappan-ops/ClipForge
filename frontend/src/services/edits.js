const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';
export function editApi(id, token, signal) {
  async function request(method, edl, version) {
    const headers = { Authorization: 'Bearer ' + token };
    if (edl) Object.assign(headers, { 'Content-Type': 'application/json', 'If-Match': '"' + version + '"' });
    const response = await fetch(new URL('/api/edits/' + encodeURIComponent(id), origin), {
      method, headers, signal, redirect: 'error', body: edl ? JSON.stringify({ edl }) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error?.message || 'Edit request failed'), { status: response.status });
    return data;
  }
  return { read: () => request('GET'), save: (edl, version) => request('PUT', edl, version) };
}
