import { Job } from '../models/operations.js';

export async function recordAnalysisProgress(run, state, completed, attempts, error) {
  const scope = { userId: run.userId, videoId: run.videoId, queue: 'analyze', outboxId: run._id, type: 'analysis' };
  const progress = Math.floor(100 * completed / run.params.stages.length);
  const fields = { ...scope, refType: 'Video', refId: run.videoId, progress, state, attempts, error: error ?? '' };
  // AnalysisRun is the authoritative progress checkpoint.
  try { await Job.updateOne(scope, { $set: fields }, { upsert: true }); }
  catch (failure) { console.error('Analysis progress write failed:', failure.message); }
}
