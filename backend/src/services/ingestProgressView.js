import { IngestOutbox } from '../models/media.js';
import { Job } from '../models/operations.js';
import { ingestSteps } from '../jobs/ingestOutbox.js';

const activeStates = ['pending', 'queued', 'needs_review'];
const compatibleJobs = {
  pending: [],
  queued: ['queued', 'processing', 'retrying'],
  completed: ['completed'],
  needs_review: ['failed', 'needs_review'],
};

function view(outbox, step, job) {
  const authoritativeState = outbox.steps?.[step];
  if (!compatibleJobs[authoritativeState]) return null;
  const percentageAvailable = Boolean(job && compatibleJobs[authoritativeState].includes(job.state)
    && Number.isFinite(job.progress) && job.progress >= 0 && job.progress <= 100);
  return {
    _id: job ? String(job._id) : `${outbox._id}:${step}`,
    outboxId: String(outbox._id),
    refId: outbox.videoId,
    type: step,
    state: percentageAvailable ? job.state : authoritativeState,
    authoritativeState,
    progress: percentageAvailable ? job.progress : null,
    percentageAvailable,
    updatedAt: percentageAvailable ? job.updatedAt : outbox.updatedAt,
  };
}

export async function listIngestProgress(userId, limit = 50) {
  const jobs = await Job.find({ userId, queue: 'ingest' }).sort({ updatedAt: -1 }).limit(limit)
    .select('_id outboxId type refId state progress updatedAt').lean();
  const active = await IngestOutbox.find({ userId, $or: ingestSteps.map((step) =>
    ({ [`steps.${step}`]: { $in: activeStates } })) }).sort({ updatedAt: -1 }).limit(limit)
    .select('_id videoId steps updatedAt').lean();
  const jobOutboxIds = jobs.map((job) => job.outboxId).filter(Boolean);
  const related = jobOutboxIds.length
    ? await IngestOutbox.find({ userId, _id: { $in: jobOutboxIds } })
      .select('_id videoId steps updatedAt').lean()
    : [];
  const outboxes = new Map([...active, ...related].map((outbox) => [String(outbox._id), outbox]));
  const byStep = new Map(jobs.map((job) => [`${job.outboxId}:${job.type}`, job]));
  return [...outboxes.values()].flatMap((outbox) => ingestSteps.map((step) =>
    view(outbox, step, byStep.get(`${outbox._id}:${step}`))).filter(Boolean))
    .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, limit);
}
