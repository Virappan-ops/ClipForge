const baseUrl = import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000';

/** @returns {Promise<import('../types.js').HealthResponse>} */
export async function fetchHealth() {
  const response = await fetch(new URL('/health', baseUrl), { signal: AbortSignal.timeout(3000) });
  if (!response.ok && response.status !== 503) {
    throw new Error(`Health request failed (${response.status})`);
  }
  return response.json();
}
