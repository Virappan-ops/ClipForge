const baseUrl = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';
const maxProxyBytes = 128 * 1024 * 1024;
const proxyTooLarge = 'Proxy too large for in-browser playback';

export async function readLimitedBlob(response, signal, tooLarge = proxyTooLarge) {
  const length = response.headers.get('Content-Length');
  if (length !== null && /^\d+$/.test(length) && Number(length) > maxProxyBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error(tooLarge);
  }
  const type = response.headers.get('Content-Type') || '';
  const reader = response.body?.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    signal?.throwIfAborted();
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        signal?.throwIfAborted();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxProxyBytes) throw new Error(tooLarge);
        chunks.push(value);
      }
    }
    return new Blob(chunks, { type });
  } catch (error) {
    void reader?.cancel().catch(() => {});
    throw error;
  } finally {
    reader?.releaseLock();
  }
}

export function createAiStudioApi({ fetchImpl = fetch, origin = baseUrl } = {}) {
  const video = (id) => `/api/videos/${encodeURIComponent(id)}`;
  async function request(resource, token, { signal, method = 'GET', body, blob = false } = {}) {
    const response = await fetchImpl(new URL(resource, origin), {
      method, signal, credentials: 'include', redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      throw new Error(payload?.error?.message || `Request failed (${response.status})`);
    }
    return blob ? readLimitedBlob(response, signal) : response.json();
  }
  return {
    capabilities: (token, signal) => request('/api/analysis/capabilities', token, { signal }),
    video: (id, token, signal) => request(video(id), token, { signal }),
    proxy: (id, token, signal) => request(`${video(id)}/stream`, token, { signal, blob: true }),
    analysis: (id, token, signal) => request(`${video(id)}/analysis`, token, { signal }),
    start: (id, token, body) => request(`${video(id)}/analyze`, token, { method: 'POST', body }),
    artifact: (id, token, panel, runId, signal, page) => {
      const query = new URLSearchParams({ runId });
      if (page !== undefined) query.set('page', String(page));
      return request(`${video(id)}/${panel}?${query}`, token, { signal });
    },
    updateMoment: (id, token, state) => request(`/api/moments/${encodeURIComponent(id)}`, token,
      { method: 'PATCH', body: typeof state === 'string' ? {state} : state }),
    generateShorts: (runId, token, body) => request(`/api/analysis/${encodeURIComponent(runId)}/generate-shorts`, token,
      { method: 'POST', body }),
    batches: (runId, token, signal) => request(`/api/analysis/${encodeURIComponent(runId)}/batches`, token, { signal }),
    batchStatus: (batchId, token, signal) => request(`/api/batches/${encodeURIComponent(batchId)}`, token, { signal }),
    retryBatchFailed: (runId, batchId, token) => request(
      `/api/analysis/${encodeURIComponent(runId)}/batches/${encodeURIComponent(batchId)}/retry-failed`,
      token,
      { method: 'POST', body: {} },
    ),
  };
}

export const aiStudioApi = createAiStudioApi();
