import { AnalysisRun, Moment, Scene, SignalSet, Transcript } from '../../models/media.js';
import { Job } from '../../models/operations.js';
import { GenerationBatch } from '../../models/shorts.js';
import { clearAnalysisDeliveries } from '../../jobs/analysisOutbox.js';
import { HttpError } from '../../utils/httpError.js';

export async function assertNoOutstandingAnalysis({ userId, videoId }) {
  // Called under the existing per-video lease. A lost request can leave the
  // Python executor reading media after the Node lease has been released.
  if (await AnalysisRun.exists({ userId, videoId, $or: [
    { submitting: true }, { engineJobId: { $exists: true }, engineCompleted: { $ne: true } },
  ] })) {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'An AI engine job may still be using this video');
  }
}

export async function cleanupVideoAnalysis({ userId, videoId }, verifyOwnership) {
  const key = { userId, videoId };
  await clearAnalysisDeliveries(key, verifyOwnership);
  const collections = [
    [GenerationBatch, key],
    [Transcript, key], [Scene, key], [SignalSet, key], [Moment, key],
    [AnalysisRun, key], [Job, { ...key, queue: 'analyze' }],
  ];
  for (const [model, filter] of collections) {
    await verifyOwnership();
    await model.deleteMany(filter);
  }
  for (const [model, filter] of collections) {
    if (await model.exists(filter)) throw new Error('Analysis cleanup was not confirmed');
  }
}
