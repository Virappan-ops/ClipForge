const baseUrl = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

export function createVideoMediaApi({ fetchImpl = fetch, origin = baseUrl, resourcePrefix = '/api/videos' } = {}) {
  const videoBase = (id) => `${resourcePrefix}/${encodeURIComponent(id)}`;

  async function requestJson(path, token, { method = 'GET', body, signal, keepalive = false } = {}) {
    const response = await fetchImpl(new URL(path, origin), {
      method,
      signal,
      keepalive,
      credentials: 'include',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 204) return null;
    if (!response.ok) {
      const payload = await response.json().catch(() => null);
      const error = new Error(payload?.error?.message || `Media request failed (${response.status})`);
      error.status = response.status;
      error.code = payload?.error?.code;
      throw error;
    }
    return response.json();
  }

  return {
    issueStreamTicket: (id, token, signal) =>
      requestJson(`${videoBase(id)}/stream-ticket`, token, { method: 'POST', body: {}, signal }),

    renewStreamTicket: (id, token, ticket, signal) =>
      requestJson(`${videoBase(id)}/stream-ticket/renew`, token, { method: 'POST', body: { ticket }, signal }),

    revokeStreamTicket: (id, token, ticket) => {
      if (!id || !token || !ticket) return Promise.resolve(null);
      return requestJson(`${videoBase(id)}/stream-ticket/revoke`, token, {
        method: 'POST',
        body: { ticket },
        keepalive: true,
      }).catch(() => null);
    },

    streamUrl: (id, ticket) => {
      const url = new URL(`${videoBase(id)}/stream`, origin);
      url.searchParams.set('ticket', ticket);
      return url.href;
    },

    waveform: (id, token, { start, end, buckets } = {}, signal) => {
      const query = new URLSearchParams();
      if (start !== undefined) query.set('start', String(start));
      if (end !== undefined) query.set('end', String(end));
      if (buckets !== undefined) query.set('buckets', String(buckets));
      const qs = query.toString();
      return requestJson(`${videoBase(id)}/waveform${qs ? `?${qs}` : ''}`, token, { signal });
    },

    filmstrip: (id, token, { start, end, count } = {}, signal) => {
      const query = new URLSearchParams({
        start: String(start ?? 0),
        end: String(end ?? 1),
        ...(count !== undefined ? { count: String(count) } : {}),
      });
      return requestJson(`${videoBase(id)}/filmstrip?${query.toString()}`, token, { signal });
    },
  };
}

export const videoMediaApi = createVideoMediaApi();
export const assetMediaApi = createVideoMediaApi({ resourcePrefix: '/api/assets' });
