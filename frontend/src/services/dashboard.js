const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';

async function getJson(path, token, options = {}) {
  const response = await fetch(new URL(path, baseUrl), {
    ...options,
    headers: { Authorization: `Bearer ${token}`, ...options.headers },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message || 'Request failed');
  return body;
}

export function dashboardSummary(token) {
  return getJson('/api/dashboard/summary', token);
}

export function dashboardActivity(token) {
  return getJson('/api/dashboard/activity', token);
}

export function eventTicket(token) {
  return getJson('/api/events/ticket', token, { method: 'POST' });
}

export function eventStream(ticket, editId) {
  const url = new URL('/api/events', baseUrl);
  url.searchParams.set('ticket', ticket);
  if (editId) url.searchParams.set('editId', editId);
  return new EventSource(url);
}
