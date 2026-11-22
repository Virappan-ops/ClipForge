const base = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

export function analyticsApi(token,fetchImpl=fetch) {
  async function call(path,method,signal) {
    const response = await fetchImpl(new URL('/api/analytics/'+path,base),{
      method,signal,credentials:'include',headers:{Authorization:'Bearer '+token},
    });
    if (response.status===204) return null;
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? 'Analytics request failed');
    return body;
  }
  const channel = id=>'channels/'+encodeURIComponent(id);
  return {
    report:(id,signal)=>call(channel(id),'GET',signal),
    consent:id=>call(channel(id)+'/consent','POST'),
    refresh:id=>call('posts/'+encodeURIComponent(id)+'/refresh','POST'),
    deleteSnapshots:id=>call(channel(id)+'/snapshots','DELETE'),
  };
}

export const displayMetric = value=>Number.isFinite(value) ? String(value) : 'Unavailable';

export function topShorts(rows) {
  const first = rows.find(({snapshot})=>Number.isFinite(snapshot?.views) &&
    snapshot.availableThrough && !snapshot.stale)?.snapshot;
  if (!first) return [];
  return rows.filter(({snapshot})=>Number.isFinite(snapshot?.views) && snapshot.startDate===first.startDate &&
    snapshot.endDate===first.endDate && snapshot.availableThrough &&
    snapshot.availableThrough===first.availableThrough && !snapshot.stale)
    .sort((a,b)=>b.snapshot.views-a.snapshot.views).slice(0,5);
}
