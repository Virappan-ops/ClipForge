import { Job } from '../models/operations.js';

const queue = 'ingest';

function key(outbox, step) {
  return { userId: outbox.userId, queue, outboxId: outbox._id, type: step };
}

async function write(outbox, step, state, attempts = 0, error) {
  const filter = key(outbox, step);
  const base = { refType: 'Video', refId: outbox.videoId };
  if (state === 'queued') {
    await Job.updateOne(filter, { $setOnInsert: { ...base, state, progress: 0,
      attempts: 0 } }, { upsert: true });
    return;
  }
  if (state === 'retrying') {
    await Job.updateOne({ ...filter, state: { $ne: 'completed' } },
      { $set: { state: 'queued', progress: 0, attempts, error: error || '' } });
    return;
  }
  const progress = state === 'completed' ? 100 : state === 'processing' ? 25 : 0;
  const fields = { ...base, state, progress, attempts, error: error || '' };
  if (state === 'processing') fields.startedAt = new Date();
  if (state === 'completed' || state === 'needs_review') fields.endedAt = new Date();
  if (state === 'processing') {
    await Job.updateOne({ ...filter, state: { $ne: 'completed' } },
      { $set: fields });
    return;
  }
  await Job.updateOne(filter, { $set: fields }, { upsert: true });
}

export async function recordIngestProgress(outbox, step, state, attempts = 0, error) {
  try { await write(outbox, step, state, attempts, error); }
  catch (writeError) {
    console.error(`Could not update derived ingest progress for ${step}: ${writeError.message}`);
  }
}
