import { randomUUID } from 'node:crypto';
import { Video } from '../models/media.js';
import { HttpError } from '../utils/httpError.js';

const durable = { writeConcern: { w: 'majority', j: true } };
const ambiguous = error => /^Mongo/.test(error?.name ?? '') || Boolean(error?.writeConcernError);

// No timeout takeover: a lost executor must be stopped before exact-token recovery.
export async function withSourceAdmission(userId, videoIds, work) {
  const ids = [...new Set(videoIds.map(String))].sort();
  const claims = [];
  const release = async () => {
    for (const claim of [...claims].reverse()) {
      await Video.updateOne({ userId, _id: claim.videoId, 'sourceAdmission.token': claim.token },
        { $unset: { sourceAdmission: 1 } }, durable);
    }
  };
  try {
    for (const videoId of ids) {
      const token = randomUUID();
      const claimed = await Video.updateOne({ userId, _id: videoId,
        sourceAdmission: { $exists: false } },
      { $set: { sourceAdmission: { token, startedAt: new Date() } } }, durable);
      if (!claimed.matchedCount) {
        // Recovery/deletion may legitimately operate after the Video row is gone.
        if (!await Video.exists({ userId, _id: videoId })) continue;
        throw new HttpError(409, 'SOURCE_ADMISSION_BUSY', 'Source admission is busy or requires offline recovery');
      }
      claims.push({ videoId, token });
    }
    const result = await work();
    await release();
    return result;
  } catch (error) {
    // Never unlock after an ambiguous write; an admission may have been accepted.
    if (!ambiguous(error)) await release();
    throw error;
  }
}

export async function recoverSourceAdmission({ userId, videoId, expectedToken, confirmExecutorsStopped }) {
  if (confirmExecutorsStopped !== true || !expectedToken) {
    throw new HttpError(409, 'NEEDS_RECOVERY', 'Stop all prior admission executors and supply the observed token');
  }
  const result = await Video.updateOne({ userId, _id: videoId, 'sourceAdmission.token': expectedToken },
    { $unset: { sourceAdmission: 1 } }, durable);
  if (!result.matchedCount) throw new HttpError(409, 'STATE_CHANGED', 'Admission token changed');
}
