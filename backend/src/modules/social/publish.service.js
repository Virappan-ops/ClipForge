import { open, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import mongoose from 'mongoose';
import { z } from 'zod';
import { AuditLog } from '../../models/operations.js';
import { PermissionRecord, VideoLease } from '../../models/media.js';
import { Post, SocialAccount } from '../../models/social.js';
import { Short } from '../../models/shorts.js';
import { HttpError } from '../../utils/httpError.js';
import { readyShortPath } from '../shorts/shorts.media.js';
import { availableVideo } from '../analysis/analysis.service.js';
import { tokenCrypto } from './tokenCrypto.js';
import { analyticsScopes, scope, revokeToken } from './youtube.oauth.js';
import { createYouTube } from './youtube.publisher.js';

const objectId = z.string().regex(/^[a-f\d]{24}$/);
export const confirmations = z.strictObject({rights:z.literal(true),channel:z.literal(true),
  metadata:z.literal(true),audience:z.literal(true),disclosures:z.literal(true)});
export const metadataInput = z.strictObject({
  title:z.string().trim().min(1).max(100).regex(/^[^<>\p{Cc}]+$/u),
  description:z.string().max(5000).regex(/^[^<>]*$/u),
  hashtags:z.array(z.string().regex(/^[\p{L}\p{N}_-]{1,40}$/u)).max(10),
});
export const uploadInput = metadataInput.extend({
  uploadAt:z.iso.datetime({offset:true}).optional(),
  shortId:objectId, accountId:objectId, checklist:confirmations,
  madeForKids:z.boolean(), synthetic:z.boolean(), paidPromotion:z.boolean(),
});
export const changeInput = z.strictObject({
  confirm:z.literal(true),checklist:confirmations,action:z.enum(['public','schedule']),
  publishAt:z.iso.datetime().optional(),
});
export const batchScheduleInput = z.strictObject({
  accountId: objectId,
  startAt: z.iso.datetime({ offset: true }),
  intervalMinutes: z.number().int().min(15).max(10080).default(120),
  checklist: confirmations,
  madeForKids: z.boolean(),
  synthetic: z.boolean(),
  paidPromotion: z.boolean(),
  items: z.array(z.strictObject({
    shortId: objectId,
    title: metadataInput.shape.title,
    description: metadataInput.shape.description,
    hashtags: metadataInput.shape.hashtags.default([]),
    uploadAt: z.iso.datetime({ offset: true }).optional(),
  })).min(1).max(10).refine((items) => new Set(items.map((i) => i.shortId)).size === items.length, 'Duplicate Short IDs'),
});
export const updateQueuedPostInput = z.strictObject({
  uploadAt: z.iso.datetime({ offset: true }).optional(),
  title: metadataInput.shape.title.optional(),
  description: metadataInput.shape.description.optional(),
  hashtags: metadataInput.shape.hashtags.optional(),
}).refine((val) => Object.keys(val).length > 0, 'Provide at least one field to update');
export const missing = () => new HttpError(404,'NOT_FOUND','Social Hub resource unavailable');
export const reconnect = () => new HttpError(409,'RECONNECT_REQUIRED','Connect the destination YouTube channel again');
export const ownerKey = (userId,id) => ({userId,_id:id});
const accountSecrets = '+accessTokenEnc +refreshTokenEnc';
const failedPrivateUpload = {platform:'youtube',status:'failed',action:'upload',visibility:'private',
  remoteId:null,claim:null,sessionStarting:{$ne:true}};

function canRetryUpload(post) {
  return post.platform==='youtube' && post.status==='failed' && post.action==='upload' && post.visibility==='private' &&
    post.remoteId==null && post.claim==null && post.sessionStarting!==true &&
    (post.uploadRetry==='resume' || (post.uploadRetry==='restart' && post.offset===0));
}

export function publicPost(post) {
  const { id,_id,shortId,socialAccountId,status,title,visibility,scheduledAt,uploadAt,attribution,remoteId,error,offset,renderIdentity } = post;
  return {id:id ?? _id,shortId,accountId:socialAccountId,status,title,visibility,scheduledAt,uploadAt,attribution,remoteId,error,
    canRetry:canRetryUpload(post),
    canReconcile:['needs_review','scheduled'].includes(status),progress:renderIdentity?.size ?
      Math.min(100,Math.floor(100*(offset ?? 0)/renderIdentity.size)) : 0};
}

export async function audit(userId,action,entityId,meta = {}) {
  await AuditLog.create({userId,action,entity:'youtube',entityId,meta});
}

function tokenFields(data,owner,id,crypto) {
  return {
    accessTokenEnc:crypto.seal(data.access_token,owner,id,'access'),
    ...(data.refresh_token && {refreshTokenEnc:crypto.seal(data.refresh_token,owner,id,'refresh')}),
    expiresAt:new Date(Date.now()+data.expires_in*1000),
  };
}

export const hasAnalyticsScopes = scopes => analyticsScopes.every(value => scopes?.includes(value));

export async function upgradeAnalytics(userId,{code,verifier,analytics},youtube=createYouTube()) {
  const {id,channelId,credentialVersion,analyticsGeneration} = analytics;
  const key = {...ownerKey(userId,id),externalId:channelId,credentialVersion,status:'connected',platform:'youtube',
    analyticsGeneration:analyticsGeneration ?? null};
  if (!await SocialAccount.exists(key)) throw reconnect();
  const grant = await youtube.connect(code,verifier);
  const scopes = grant.scope?.split(/\s+/);
  if (!hasAnalyticsScopes(scopes) || !grant.refresh_token) throw reconnect();
  if ((await youtube.channel(grant.access_token)).externalId!==channelId) throw reconnect();
  const renewed = await youtube.refresh(grant.refresh_token);
  if ((renewed.scope && !hasAnalyticsScopes(renewed.scope.split(/\s+/))) ||
      (await youtube.channel(renewed.access_token)).externalId!==channelId) throw reconnect();
  const result = await SocialAccount.updateOne(key,{$set:{
    ...tokenFields({...renewed,refresh_token:renewed.refresh_token ?? grant.refresh_token},userId,id,tokenCrypto()),
    scopes,analyticsEnabled:true,analyticsCheckedAt:new Date(),
  },$inc:{credentialVersion:1}});
  if (!result.matchedCount) throw reconnect();
}
export async function connectAccount(userId,{code,verifier},youtube=createYouTube()) {
  const crypto = tokenCrypto();
  const data = await youtube.connect(code,verifier);
  if (!data.scope?.split(' ').includes(scope)) throw reconnect();
  const channel = await youtube.channel(data.access_token);
  const key = {userId,platform:'youtube',externalId:channel.externalId};
  const existing = await SocialAccount.findOne(key).select(accountSecrets);
  if (!data.refresh_token && !existing?.refreshTokenEnc) throw reconnect();
  if (existing) {
    const changed = await SocialAccount.updateOne({...key,_id:existing.id,credentialVersion:existing.credentialVersion},
      {$set:{...tokenFields(data,userId,existing.id,crypto),displayName:channel.displayName,status:'connected',scopes:[scope]},
        $inc:{credentialVersion:1}});
    if (!changed.matchedCount) throw reconnect();
  } else {
    const id = new mongoose.Types.ObjectId();
    await SocialAccount.create({_id:id,...key,displayName:channel.displayName,status:'connected',scopes:[scope],
      credentialVersion:1,...tokenFields(data,userId,id,crypto)});
  }
}

export async function disconnectAccount(userId,id,revoke=revokeToken) {
  const row = await SocialAccount.findOneAndUpdate(ownerKey(userId,id),{$set:{
    status:'disconnected',analyticsEnabled:false,analyticsPurgePending:true},
    $unset:{accessTokenEnc:1,refreshTokenEnc:1,expiresAt:1},$inc:{credentialVersion:1,analyticsGeneration:1}},{returnDocument:'before'})
    .select(accountSecrets);
  if (!row) throw missing();
  let revoked = false;
  const field = row.refreshTokenEnc ? 'refresh' : 'access';
  const encrypted = row.refreshTokenEnc ?? row.accessTokenEnc;
  if (encrypted) {
    try { revoked = await revoke(tokenCrypto().open(encrypted,userId,id,field)); } catch { /* Local disconnect is already durable. */ }
  }
  await audit(userId,'youtube.disconnect',id,{revoked});
  return {revoked};
}

export async function connectedAccount(userId,id) {
  const row = await SocialAccount.findOne({...ownerKey(userId,id),platform:'youtube',status:'connected'})
    .select(accountSecrets);
  if (!row) throw reconnect();
  return row;
}

export async function accessToken(account,youtube,{analytics=false,force=false}={}) {
  const {userId,id,accessTokenEnc,refreshTokenEnc,expiresAt,credentialVersion} = account;
  const crypto = tokenCrypto();
  if (!force && accessTokenEnc && Number(expiresAt)>Date.now()+30000) return crypto.open(accessTokenEnc,userId,id,'access');
  if (!refreshTokenEnc) throw reconnect();
  const data = await youtube.refresh(crypto.open(refreshTokenEnc,userId,id,'refresh'));
  if (data.scope && !data.scope.split(' ').includes(scope)) throw reconnect();
  const scopes = data.scope?.split(/\s+/);
  const result = await SocialAccount.updateOne({...ownerKey(userId,id),status:'connected',credentialVersion},
    {$set:{...tokenFields(data,userId,id,crypto),...(scopes && {scopes})},$inc:{credentialVersion:1}});
  if (!result.matchedCount) throw reconnect();
  account.credentialVersion++;
  if (analytics && scopes && !hasAnalyticsScopes(scopes)) throw reconnect();
  return data.access_token;
}

export async function sourceForPublish(userId,shortId) {
  const short = await Short.findOne(ownerKey(userId,shortId));
  if (!short) throw missing();
  let file;
  try { file = await readyShortPath(short); } catch { throw missing(); }
  const video = await availableVideo({userId,videoId:short.videoId});
  const permission = await PermissionRecord.findOne({userId,videoId:video._id}).lean();
  if (!permission || !['licensed','public-domain','self-recorded'].includes(permission.type) ||
      !permission.attestedAt || !permission.attestedBy) {
    throw new HttpError(403,'SOURCE_PERMISSION_REQUIRED','An attested source permission is required');
  }
  const credit = [permission.creatorName,permission.sourceUrl].filter(Boolean).join(' — ');
  if (permission.type==='licensed' && !credit) {
    throw new HttpError(422,'ATTRIBUTION_REQUIRED','Add creator or source attribution to the licensed video');
  }
  return {short,video,file,attribution:credit ? 'Source: '+credit : ''};
}

export function withAttribution(description,attribution) {
  const combined = attribution && !description.split('\n').includes(attribution)
    ? [description,attribution].filter(Boolean).join('\n\n') : description;
  if (Buffer.byteLength(combined)>5000 || /[<>]/.test(combined)) {
    throw new HttpError(400,'DESCRIPTION_INVALID','Description including attribution must be valid YouTube text up to 5000 bytes');
  }
  return combined;
}

function fileIdentity(info) {
  return { size:info.size, dev:info.dev, ino:info.ino, mtime:info.mtimeMs };
}
export async function checkedRender(post,source) {
  if (source.short.delivery !== post.renderIdentity.delivery ||
      source.short.attemptToken !== post.renderIdentity.attemptToken) throw missing();
  const handle = await open(source.file,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink!==1 || Object.entries(fileIdentity(info))
      .some(([field,value]) => post.renderIdentity[field]!==value)) throw missing();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function withShortPublishing(userId, shortId, work) {
  const token = randomUUID();
  const durable = { writeConcern: { w: 'majority', j: true } };
  const row = await Short.updateOne({ userId, _id: shortId, status: 'ready', deletion: { $exists: false } },
    { $addToSet: { publishingClaims: token } }, durable);
  if (!row.matchedCount) throw new HttpError(409, 'SHORT_UNAVAILABLE', 'A ready, non-deleting Short is required');
  try {
    const result = await work();
    await Short.updateOne({ userId, _id: shortId, publishingClaims: token }, { $pull: { publishingClaims: token } }, durable);
    return result;
  } catch (error) {
    // An uncertain write retains its admission evidence for guarded offline review.
    if (!/^Mongo/.test(error?.name ?? '') && !error.writeConcernError) {
      await Short.updateOne({ userId, _id: shortId, publishingClaims: token }, { $pull: { publishingClaims: token } }, durable);
    }
    throw error;
  }
}

export async function recoverShortPublishing({ userId, shortId, expectedToken, confirmExecutorsStopped }) {
  const fail = () => new HttpError(409, 'NEEDS_RECOVERY', 'Stop prior API/worker executors and supply the exact publication admission token');
  if (confirmExecutorsStopped !== true || !expectedToken) throw fail();
  const row = await Short.findOne({ userId, _id: shortId, publishingClaims: expectedToken }).lean();
  if (!row || await VideoLease.exists({ userId, videoId: row.videoId }) ||
      await Post.exists({ userId, shortId, $or: [ { claim: { $type: 'string' } },
        { status: { $in: ['uploading', 'publishing', 'needs_review'] } }, { sessionStarting: true } ] })) throw fail();
  const result = await Short.updateOne({ userId, _id: shortId, publishingClaims: expectedToken },
    { $pull: { publishingClaims: expectedToken } }, { writeConcern: { w: 'majority', j: true } });
  if (!result.matchedCount) throw fail();
}

export async function queuePrivate(userId, input) {
  return withShortPublishing(userId, input.shortId, () => queuePrivateAdmitted(userId, input));
}
async function queuePrivateAdmitted(userId,input) {
  const account = await connectedAccount(userId,input.accountId);
  const source = await sourceForPublish(userId,input.shortId);
  const {short,attribution,file} = source;
  const key = {userId,idempotencyKey:String(short._id)+'-youtube-'+account.externalId};
  const prior = await Post.findOne(key);
  const uploadAt = input.uploadAt ? new Date(input.uploadAt) : null;
  const assertSlot = post => {
    if (+(post.uploadAt ?? 0)!==+(uploadAt ?? 0)) {
      throw new HttpError(409,'UPLOAD_SLOT_CONFLICT',post.uploadAt
        ? 'Private upload already set for '+post.uploadAt.toISOString() : 'An immediate upload already exists',
      {uploadAt:post.uploadAt ?? null});
    }
  };
  if (prior) assertSlot(prior);
  if (prior && prior.status!=='draft') return prior;
  if (input.uploadAt) futureDate(input.uploadAt);
  const description = withAttribution(input.description,attribution);
  const renderIdentity = {...fileIdentity(await stat(file)),delivery:short.delivery,attemptToken:short.attemptToken};
  const draft = { ...key,shortId:short._id,platform:'youtube',socialAccountId:account._id,channelId:account.externalId,
    title:input.title,description,hashtags:input.hashtags,status:'draft',visibility:'private',action:'upload',delivery:1,
    renderIdentity,attribution,uploadAt,checklist:input.checklist,madeForKids:input.madeForKids,
    synthetic:input.synthetic,paidPromotion:input.paidPromotion,offset:0 };
  let post = prior;
  if (!post) {
    try { post = await Post.create(draft); }
    catch (error) {
      if (error.code!==11000) throw error;
      post = await Post.findOne(key);
    }
  }
  assertSlot(post);
  if (post.status!=='draft') return post;
  if (post.attribution!==attribution || post.renderIdentity.delivery!==renderIdentity.delivery ||
      post.renderIdentity.attemptToken!==renderIdentity.attemptToken) {
    throw new HttpError(409,'DRAFT_CHANGED','The source or attribution changed since this post was prepared');
  }
  await audit(userId,'youtube.private_confirmed',post._id,{shortId:short.id,channelId:account.externalId,uploadAt});
  const queued = await Post.findOneAndUpdate({...key,status:'draft'},{$set:{status:'queued'}},{returnDocument:'after'});
  return queued ?? Post.findOne(key);
}

export async function retryPrivateUpload(userId,id) {
  const row = await Post.findOne(ownerKey(userId, id));
  if (!row) throw missing();
  return withShortPublishing(userId, row.shortId, () => retryPrivateAdmitted(userId, id));
}
async function retryPrivateAdmitted(userId,id) {
  const key = ownerKey(userId,id);
  const row = await Post.findOne(key);
  if (!row) throw missing();
  const rejected = () => new HttpError(409,'UPLOAD_RETRY_UNAVAILABLE','This private upload cannot be safely retried');
  if (!canRetryUpload(row)) throw rejected();
  const account = await connectedAccount(userId,row.socialAccountId);
  if (account.externalId!==row.channelId) throw reconnect();
  const post = await Post.findOneAndUpdate({
    ...key,...failedPrivateUpload,delivery:row.delivery,uploadRetry:row.uploadRetry,
    ...(row.uploadRetry==='resume' ? {sessionEnc:{$type:'string',$ne:''}} : {sessionEnc:null,offset:0}),
  },{
    $set:{status:'queued',attempts:0},$inc:{delivery:1},$unset:{uploadRetry:1,error:1,nextAttemptAt:1},
  },{returnDocument:'after'});
  if (!post) throw rejected();
  await audit(userId,'youtube.private_retry_confirmed',id,{delivery:post.delivery});
  return post;
}

export function futureDate(value) {
  const date = new Date(value);
  if (!Number.isFinite(+date) || +date<=Date.now()+60000) {
    throw new HttpError(400,'SCHEDULE_TOO_SOON','Choose a schedule more than one minute in the future');
  }
  return date;
}

export async function queueVisibility(userId,id,input) {
  const row = await Post.findOne(ownerKey(userId, id));
  if (!row) throw missing();
  return withShortPublishing(userId, row.shortId, () => queueVisibilityAdmitted(userId, id, input));
}
async function queueVisibilityAdmitted(userId,id,input) {
  const key = ownerKey(userId,id);
  const row = await Post.findOne(key);
  if (!row) throw missing();
  if (row.status!=='private_review' || !row.remoteId) throw new HttpError(409,'PRIVATE_REVIEW_REQUIRED','Review the private upload first');
  const source = await sourceForPublish(userId,row.shortId);
  if (source.attribution!==row.attribution) throw new HttpError(409,'ATTRIBUTION_CHANGED','Source attribution changed. Review in YouTube Studio.');
  await connectedAccount(userId,row.socialAccountId);
  const scheduledAt = input.action==='schedule' ? futureDate(input.publishAt) : null;
  await audit(userId,'youtube.'+input.action+'_confirmed',id,{scheduledAt,remoteId:row.remoteId});
  const post = await Post.findOneAndUpdate({...key,status:'private_review',delivery:row.delivery},
    {$set:{status:'queued',action:input.action,scheduledAt,attempts:0,
      ...(row.uploadAt && {visibilityDelivery:row.delivery+1})},$inc:{delivery:1},$unset:{error:1,nextAttemptAt:1}},
    {returnDocument:'after'});
  if (!post) throw new HttpError(409,'POST_CHANGED','Refresh the post status');
  return post;
}

export async function publishReadiness(userId, shortId) {
  const short = await Short.findOne(ownerKey(userId, shortId)).lean();
  if (!short) throw missing();

  let renderedMp4Ready = false;
  try {
    await readyShortPath(short);
    renderedMp4Ready = true;
  } catch { /* reported cleanly in checklist */ }

  let permissionAttested = false;
  let attributionResolved = false;
  let attribution = '';
  let sourceError = null;
  try {
    const video = await availableVideo({ userId, videoId: short.videoId });
    const permission = await PermissionRecord.findOne({ userId, videoId: video._id }).lean();
    permissionAttested = Boolean(
      permission
      && ['licensed', 'public-domain', 'self-recorded'].includes(permission.type)
      && permission.attestedAt
      && permission.attestedBy,
    );
    const credit = [permission?.creatorName, permission?.sourceUrl].filter(Boolean).join(' — ');
    attribution = credit ? `Source: ${credit}` : '';
    attributionResolved = permission?.type !== 'licensed' || Boolean(credit);
  } catch (err) {
    sourceError = err?.message || 'Source video unavailable';
  }

  const [connectedCount, existingPosts] = await Promise.all([
    SocialAccount.countDocuments({ userId, platform: 'youtube', status: 'connected' }),
    Post.find({ userId, shortId: short._id, platform: 'youtube', status: { $ne: 'cancelled' } })
      .sort({ updatedAt: -1 })
      .limit(5)
      .lean(),
  ]);

  const titleOk = typeof short.title === 'string' && short.title.trim().length > 0 && short.title.trim().length <= 100 && !/[<>]/.test(short.title);
  let descOk = true;
  try {
    withAttribution(short.description || '', attribution);
  } catch {
    descOk = false;
  }

  const checks = {
    renderedMp4Ready,
    permissionAttested,
    attributionResolved,
    youtubeConnected: connectedCount > 0,
    metadataComplete: titleOk && descOk,
  };

  const blockers = [];
  if (!checks.renderedMp4Ready) blockers.push('Rendered MP4 is not ready yet.');
  if (sourceError) blockers.push(sourceError);
  if (!checks.permissionAttested) blockers.push('Source video permission must be attested before publishing.');
  if (!checks.attributionResolved) blockers.push('Licensed source requires creator or URL attribution.');
  if (!checks.youtubeConnected) blockers.push('Connect a YouTube channel in Social Accounts.');
  if (!checks.metadataComplete) blockers.push('Review title and description length/characters.');

  return {
    shortId: String(short._id),
    ready: Object.values(checks).every(Boolean),
    checks,
    blockers,
    attribution,
    existingPosts: existingPosts.map(publicPost),
  };
}

export async function batchQueuePrivate(userId, input) {
  await connectedAccount(userId, input.accountId);
  const baseTime = futureDate(input.startAt);
  const results = [];

  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i];
    const slotTime = item.uploadAt
      ? futureDate(item.uploadAt).toISOString()
      : new Date(baseTime.getTime() + i * input.intervalMinutes * 60_000).toISOString();
    try {
      const post = await queuePrivate(userId, {
        shortId: item.shortId,
        accountId: input.accountId,
        title: item.title,
        description: item.description,
        hashtags: item.hashtags ?? [],
        uploadAt: slotTime,
        checklist: input.checklist,
        madeForKids: input.madeForKids,
        synthetic: input.synthetic,
        paidPromotion: input.paidPromotion,
      });
      results.push({ shortId: item.shortId, ok: true, post: publicPost(post), error: null, code: null });
    } catch (error) {
      results.push({
        shortId: item.shortId,
        ok: false,
        post: null,
        error: error?.message || 'Could not schedule Short',
        code: error?.code || 'SCHEDULE_FAILED',
      });
    }
  }
  return { results };
}

const queuedMutablePredicate = {
  platform: 'youtube',
  status: 'queued',
  action: 'upload',
  visibility: 'private',
  remoteId: null,
  claim: null,
  sessionStarting: { $ne: true },
  sessionEnc: { $exists: false },
};

export async function rescheduleQueuedPost(userId, postId, input) {
  const key = ownerKey(userId, postId);
  const row = await Post.findOne(key).select('+sessionEnc');
  if (!row) throw missing();
  if (row.status !== 'queued' || row.action !== 'upload' || row.claim || row.remoteId || row.sessionStarting || row.sessionEnc) {
    throw new HttpError(409, 'UPLOAD_IN_PROGRESS', 'This upload has already started or cannot be edited in its current state');
  }

  const nextSet = {};
  if (input.uploadAt !== undefined) {
    nextSet.uploadAt = futureDate(input.uploadAt);
  }
  if (input.title !== undefined) nextSet.title = input.title;
  if (input.description !== undefined) nextSet.description = withAttribution(input.description, row.attribution || '');
  if (input.hashtags !== undefined) nextSet.hashtags = input.hashtags;

  const updated = await Post.findOneAndUpdate(
    { ...key, ...queuedMutablePredicate, delivery: row.delivery },
    { $set: nextSet, $inc: { delivery: 1 } },
    { returnDocument: 'after' },
  );
  if (!updated) {
    throw new HttpError(409, 'UPLOAD_IN_PROGRESS', 'Upload state changed concurrently; refresh and check its status');
  }
  await audit(userId, 'youtube.upload_rescheduled', updated.id, { uploadAt: updated.uploadAt });
  return updated;
}

export async function cancelQueuedPost(userId, postId) {
  const key = ownerKey(userId, postId);
  const row = await Post.findOne(key).select('+sessionEnc');
  if (!row) throw missing();
  if (row.status === 'cancelled') return row;
  if (row.status !== 'queued' || row.action !== 'upload' || row.claim || row.remoteId || row.sessionStarting || row.sessionEnc) {
    throw new HttpError(409, 'UPLOAD_IN_PROGRESS', 'Upload has already started or completed and cannot be cancelled');
  }

  const cancelled = await Post.findOneAndUpdate(
    { ...key, ...queuedMutablePredicate, delivery: row.delivery },
    {
      $set: { status: 'cancelled' },
      $unset: { idempotencyKey: 1, uploadAt: 1, scheduledAt: 1, nextAttemptAt: 1, error: 1 },
      $inc: { delivery: 1 },
    },
    { returnDocument: 'after' },
  );
  if (!cancelled) {
    throw new HttpError(409, 'UPLOAD_IN_PROGRESS', 'Upload was claimed by the publish worker before cancellation');
  }
  await audit(userId, 'youtube.upload_cancelled', cancelled.id, { shortId: String(cancelled.shortId) });
  return cancelled;
}
