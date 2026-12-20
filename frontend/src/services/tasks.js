const origin = import.meta.env?.VITE_API_BASE_URL || 'http://localhost:4000';

export function tasksApi(token, signal, fetchImpl = fetch) {
  return {
    async list() {
      const response = await fetchImpl(new URL('/api/tasks', origin), {
        method: 'GET',
        signal,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.error?.message ?? `Background tasks failed (${response.status})`);
      }
      return response.json();
    },
  };
}

export function taskTone(task) {
  if (!task) return 'neutral';
  if (task.stage === 'completed') return 'success';
  if (['failed', 'waiting_worker', 'recovery_required'].includes(task.stage)) return 'error';
  return 'neutral';
}

export function taskProgressMeta(task) {
  if (!task) return { showBar: false, indeterminate: false, percent: null };
  const percent = Number.isFinite(task.percent) ? task.percent : null;
  const percentAvailable = Boolean(task.percentAvailable) && percent !== null;
  if (task.stage === 'running') {
    return { showBar: true, indeterminate: !percentAvailable, percent };
  }
  if (task.stage === 'queued' || task.stage === 'accepted') {
    return { showBar: true, indeterminate: true, percent: null };
  }
  return { showBar: false, indeterminate: false, percent: null };
}
