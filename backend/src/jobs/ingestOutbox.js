import { randomUUID } from 'node:crypto';
import { IngestOutbox } from '../models/media.js';

export const ingestSteps = Object.freeze(['probe', 'thumbnail', 'proxy', 'audio']);

export async function createIngestOutbox(userId, videoId) {
  const steps = Object.fromEntries(ingestSteps.map((step) => [step, 'pending']));
  return IngestOutbox.create({ userId, videoId, generationId: randomUUID(), steps });
}

export function ingestJobId(outbox, step) {
  return `ingest-${outbox._id}-${step}`;
}

export async function markIngestStep(outbox, step, state, lastError) {
  if (!ingestSteps.includes(step) || !['pending', 'queued', 'completed', 'needs_review'].includes(state)) {
    throw new Error('Invalid ingest step state');
  }
  const update = { $set: { [`steps.${step}`]: state } };
  if (lastError) update.$set.lastError = String(lastError).slice(0, 500);
  const result = await IngestOutbox.updateOne({ _id: outbox._id, userId: outbox.userId,
    videoId: outbox.videoId, generationId: outbox.generationId }, update);
  if (result.matchedCount !== 1) throw new Error('Ingest outbox update was not confirmed');
}
