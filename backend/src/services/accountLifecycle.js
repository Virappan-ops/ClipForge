import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { User } from '../models/user.js';
import { HttpError } from '../utils/httpError.js';
import { accountOperationLimit } from '../config/resourceLimits.js';

export const activeAccount = { deletionState: { $exists:false } };
const durable = { writeConcern:{w:'majority',j:true} };

// No time-based takeover. A lost process or ambiguous acknowledgement needs offline review.
function requireOwner(userId) {
  if (!mongoose.isObjectIdOrHexString(userId)) throw new Error('Invalid operation owner');
}
export async function admit(userId, kind, file, fileRoot, audioAssetId) {
  requireOwner(userId);
  const token = audioAssetId ? 'audio-' + randomUUID() : randomUUID();
  const filter = {_id:userId,...activeAccount};
  if (accountOperationLimit) filter.$expr = { $lt: [{ $size: { $ifNull: ['$accountOperations', []] } }, accountOperationLimit] };
  if (kind === 'audio-catalog') filter['accountOperations.kind'] = { $ne: kind };
  const result = await User.updateOne(filter, {
    $push:{accountOperations:{token,kind,file,fileRoot,audioAssetId,startedAt:new Date()}}
  },durable);
  if (!result.matchedCount) {
    if (accountOperationLimit && await User.exists({ _id:userId,...activeAccount,
      $expr: { $gte: [{ $size: { $ifNull: ['$accountOperations', []] } }, accountOperationLimit] } })) {
      throw new HttpError(429,'ACCOUNT_RESOURCE_BUSY','Account concurrent operation limit reached');
    }
    throw new HttpError(409,'ACCOUNT_UNAVAILABLE','Account is unavailable for this operation');
  }
  return token;
}
export async function release(userId,token) {
  requireOwner(userId);
  if (!token) throw new Error('Missing operation token');
  await User.updateOne({_id:userId,'accountOperations.token':token},{$pull:{accountOperations:{token}}},durable);
}
function ambiguousDatabaseFailure(error) {
  return Boolean(error && (/^Mongo/.test(error.name) || error.writeConcernError ||
    ambiguousDatabaseFailure(error.cause) || error.errors?.some?.(ambiguousDatabaseFailure)));
}
export async function withAccount(userId,kind,work) {
  const token = await admit(userId,kind);
  let result;
  try { result = await work(); }
  catch (error) {
    // A write may have reached MongoDB even when its acknowledgement did not.
    if (!ambiguousDatabaseFailure(error)) await release(userId,token);
    throw error;
  }
  await release(userId,token);
  return result;
}
// Internal primitive only. Busy accounts stay active; a caller must retry explicitly.
export async function beginDeletion(userId, proof = null) {
  requireOwner(userId);
  const filter = { _id:userId, ...activeAccount, 'accountOperations.0':{ $exists:false } };
  if (proof !== null) {
    const version = proof.sessionVersion ?? 0;
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error('Invalid expected session version');
    }
    const versionFilter = version === 0
      ? { $or:[{ sessionVersion:0 }, { sessionVersion:{ $exists:false } }, { sessionVersion:null }] }
      : { sessionVersion:version };
    if (typeof proof.googleSubject === 'string' && proof.googleSubject) {
      filter.$and = [versionFilter, { googleSubject:proof.googleSubject }];
    } else if (typeof proof.passwordHash === 'string' && proof.passwordHash) {
      filter.$and = [versionFilter, { passwordHash:proof.passwordHash, googleSubject:{ $exists:false } }];
    } else {
      throw new Error('Invalid deletion credential proof');
    }
  }
  return (await User.updateOne(filter,
    {$set:{deletionState:'deleting'},$inc:{sessionVersion:1}},durable)).modifiedCount === 1;
}
export function ownedJob(kind,run) {
  return (job,...args) => withAccount(job.data.userId,kind,()=>run(job,...args));
}
