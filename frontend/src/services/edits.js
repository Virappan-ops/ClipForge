import { readLimitedBlob } from './aiStudio.js';

const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';
export function exportableRevision(state) {
  return state.shortStatus === 'draft' && !state.adjusting && !state.dirty && !state.conflict && state.saveStatus === 'idle' &&
    Number.isSafeInteger(state.revision) && state.editRevision === state.revision ? state.revision : null;
}

export function exportSettings(edl, edge, ratio, fps) {
  const long = edge * 16 / 9;
  const [width,height] = ratio === '1:1' ? [edge,edge] : ratio === '9:16' ? [edge,long] : [long,edge];
  const regions = edl.layout.regions.map(region => {
    const rect = region.dstRect;
    return { ...region, dstRect: rect.map((n,i) => Math.round(n * (i % 2 ? height / edl.resolution[1] : width / edl.resolution[0]))) };
  });
  return { ...edl, resolution: [width,height], fps, layout: { ...edl.layout, regions },
    export: { ...edl.export, width, height, fps } };
}

export function editApi(id, token, signal) {
  async function request(method, edl, version, suffix = '') {
    const accessToken = typeof token === 'function' ? token() : token;
    const headers = { Authorization: 'Bearer ' + accessToken };
    if (edl) headers['Content-Type'] = 'application/json';
    if (version !== undefined) headers['If-Match'] = '"' + version + '"';
    const response = await fetch(new URL('/api/edits/' + encodeURIComponent(id) + suffix, origin), {
      method, headers, signal, redirect: 'error', body: edl ? JSON.stringify({ edl }) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error?.message || 'Edit request failed'), { status: response.status });
    return data;
  }
  return { read: () => request('GET'), save: (edl, version) => request('PUT', edl, version),
    reEdit: () => request('POST', undefined, undefined, '/re-edit'),
    start: version => request('POST', undefined, version, '/render'),
    cancel: delivery => request('POST', undefined, delivery, '/render/cancel'),
    status: () => request('GET', undefined, undefined, '/render-status'),
    captionTranscript: latest => request('GET', undefined, undefined, '/caption-transcript' + (latest ? '?latest=1' : '')),
    async download(shortId) {
      const response = await fetch(new URL('/api/shorts/' + encodeURIComponent(shortId) + '/file', origin), {
        headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal,
      });
      if (!response.ok) throw new Error('Download unavailable (' + response.status + ')');
      return readLimitedBlob(response, signal, 'Export exceeds the 128 MiB browser download limit');
    } };
}
