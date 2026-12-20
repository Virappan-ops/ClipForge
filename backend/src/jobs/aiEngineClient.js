import { setTimeout as pause } from 'node:timers/promises';
import { env } from '../config/env.js';

const requestMs = 15_000;
const maxBytes = 64 * 1024 * 1024;
const jobIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const stageMs = {
  transcribe: 60 * 60_000,
  scenes: 15 * 60_000,
  signals: 15 * 60_000,
  vision: 10 * 60_000,
  score: 15 * 60_000,
};

export class EngineError extends Error {
  constructor(message, disposition) {
    super(message);
    this.disposition = disposition;
  }
}

export function createEngineClient({ fetchImpl = fetch, interval = 1000, budgets = stageMs } = {}) {
  const url = new URL(env.aiEngineUrl);
  async function request(endpoint, { method = 'GET', body, signal, timeoutMs = requestMs }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(new URL(endpoint, url), {
      method, body, signal: deadline, redirect: 'error',
      headers: body ? { 'Content-Type': 'application/json' } : {},
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (method === 'GET' && response.status === 404) {
        throw new EngineError('AI engine job is missing or expired', 'missing');
      }
      const rejected = method === 'POST' && [400, 404, 405, 413, 422].includes(response.status);
      throw new EngineError(`AI engine returned HTTP ${response.status}`, rejected ? 'rejected' : 'unknown');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error('AI engine response exceeds size limit');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  return {
    async health(signal) {
      return request('/v1/health', { signal, timeoutMs: 8000 });
    },
    async submit(payload, signal) {
      const body = JSON.stringify(payload);
      if (Buffer.byteLength(body) > maxBytes) throw new EngineError('AI engine request exceeds size limit', 'rejected');
      const response = await request('/v1/jobs', { method: 'POST', body, signal });
      if (typeof response?.jobId !== 'string' || !jobIdPattern.test(response.jobId)) {
        throw new EngineError('AI engine returned no valid job ID', 'unknown');
      }
      return response.jobId;
    },
    async poll(id, stage, signal) {
      if (typeof id !== 'string' || !jobIdPattern.test(id)) throw new EngineError('Invalid persisted engine job ID', 'unknown');
      const budget = AbortSignal.timeout(budgets[stage]);
      const polling = AbortSignal.any([signal, budget]);
      try {
        while (true) {
          polling.throwIfAborted();
          const response = await request(`/v1/jobs/${id}`, { signal: polling });
          switch (response?.state) {
            case 'completed':
              if (response.result == null) throw new EngineError('AI engine completed without a result', 'failed');
              return response.result;
            case 'failed': throw new EngineError(response.error || 'AI engine stage failed', 'failed');
            case 'cancelled': throw new EngineError('AI engine stage was cancelled', 'unknown');
            case 'queued':
            case 'running': await pause(interval, undefined, { signal: polling }); break;
            default: throw new EngineError('Invalid AI engine job state', 'unknown');
          }
        }
      } catch (error) {
        if (budget.aborted && !signal.aborted) throw new EngineError('AI engine stage timed out', 'timeout');
        throw error;
      }
    },
  };
}
