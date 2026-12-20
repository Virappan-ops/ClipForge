import { GenerationBatch } from '../../models/shorts.js';
import { User } from '../../models/user.js';
import { release, withAccount } from '../../services/accountLifecycle.js';
import { HttpError } from '../../utils/httpError.js';

// Internal offline operation, deliberately not exposed as an HTTP endpoint.
// Token fencing protects durable checkpoints; it cannot cancel an already-dispatched
// child operation. The operator must stop ALL API executors before invoking this.
export async function recoverBatchOffline(userId, batchId, observedToken, verifyQuiescence) {
  if (!observedToken || typeof verifyQuiescence !== 'function') throw new Error('Offline executor proof required');
  await verifyQuiescence();
  const kind = `batch-recovery:${batchId}:${observedToken}`;
  const result = await withAccount(userId, kind, async () => {
    let row = await GenerationBatch.findOne({ userId, _id: batchId }).lean();
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'Batch unavailable');
    if (row.recovery?.token !== observedToken) {
      await verifyQuiescence();
      row = await GenerationBatch.findOneAndUpdate({ userId, _id: batchId,
        status: 'running', executorToken: observedToken }, {
        $set: { status: 'partial', recovery: { token: observedToken,
          operationToken: row.executorAccountToken ?? null, pending: true } },
        $unset: { executorToken: 1, executorAccountToken: 1 },
      }, { returnDocument: 'after', writeConcern: { w: 'majority', j: true } }).lean();
      if (!row) throw new HttpError(409, 'BATCH_EXECUTOR_CHANGED', 'Observed batch executor changed');
    }
    if (!row.recovery.pending) return { recovered: true, automatic: false };
    await verifyQuiescence();
    const oldToken = row.recovery.operationToken;
    if (oldToken) {
      const owner = await User.findOne({ _id: userId }).select('accountOperations').lean();
      const operation = owner?.accountOperations?.find(op => op.token === oldToken);
      if (operation && operation.kind !== 'http:POST') throw new Error('Unexpected batch admission claim');
      await release(userId, oldToken);
    }
    const finished = await GenerationBatch.updateOne({ userId, _id: batchId,
      'recovery.token': observedToken, 'recovery.pending': true, executorToken: { $exists: false } },
    { $set: { 'recovery.pending': false } }, { writeConcern: { w: 'majority', j: true } });
    if (!finished.matchedCount) throw new HttpError(409, 'BATCH_EXECUTOR_CHANGED', 'Recovery state changed');
    return { recovered: true, automatic: false };
  });
  // A lost acknowledgement may have retained an earlier recovery admission.
  // Only this exact operation's claims may be retired, after offline proof again.
  await verifyQuiescence();
  const owner = await User.findOne({ _id: userId }).select('accountOperations').lean();
  for (const operation of owner?.accountOperations ?? []) {
    if (operation.kind === kind) await release(userId, operation.token);
  }
  return result;
}
