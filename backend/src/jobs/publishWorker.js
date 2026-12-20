import { admit, release, withAccount } from '../services/accountLifecycle.js';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { Post, SocialAccount } from '../models/social.js';
import { User } from '../models/user.js';
import { accessToken, audit, checkedRender, connectedAccount, futureDate, reconnect, sourceForPublish } from '../modules/social/publish.service.js';
import { tokenCrypto } from '../modules/social/tokenCrypto.js';
import { createYouTube, unknown } from '../modules/social/youtube.publisher.js';

const queueName = 'clipforge-publish';
const claimMs = 90000;
const chunkSize = 4*1024*1024;
const maxAttempts = 3;
const recoverableUploadErrors = new Set(['YOUTUBE_QUOTA','RECONNECT_REQUIRED','TOKEN_REFRESH_FAILED','YOUTUBE_TEMPORARY']);
const dueBy = now => ({$and:[
  {$or:[{uploadAt:null},{uploadAt:{$lte:now}}]},
  {$or:[{nextAttemptAt:{$exists:false}},{nextAttemptAt:{$lte:now}}]},
]});
const publicError = error => ['REMOTE_OUTCOME_UNKNOWN','RECONNECT_REQUIRED','TOKEN_REFRESH_FAILED','YOUTUBE_TEMPORARY',
  'YOUTUBE_QUOTA','YOUTUBE_REJECTED','SOURCE_PERMISSION_REQUIRED','ATTRIBUTION_REQUIRED','SCHEDULE_TOO_SOON',
  'NOT_FOUND','DELETE_IN_PROGRESS','CREDENTIAL_UNAVAILABLE','PRIVATE_UPLOAD_INTENT_REQUIRED'].includes(error.code) ? error.code : 'PUBLISH_FAILED';

async function upload(post,youtube,token,guard,checkpoint,source,signal) {
  const crypto = tokenCrypto();
  const args = [post.userId,post.id,'upload-session'];
  const length = post.renderIdentity.size;
  if (!Number.isSafeInteger(length) || length<=0) throw unknown();
  // No worker can open another session once an unresolved insert has started.
  if (post.sessionStarting) throw unknown();
  const handle = await checkedRender(post,source);
  try {
    await guard();
    let url = post.sessionEnc && crypto.open(post.sessionEnc,...args);
    let result;
    if (url) result = await youtube.probe(url,token,length,signal);
    else {
      await checkpoint({sessionStarting:true});
      try { url = await youtube.begin(post,token,length,signal); }
      catch (error) {
        if (['YOUTUBE_REJECTED','YOUTUBE_QUOTA','RECONNECT_REQUIRED'].includes(error.code)) {
          await checkpoint({sessionStarting:false});
        }
        throw error;
      }
      await checkpoint({sessionStarting:false,sessionEnc:crypto.seal(url,...args)});
      result = {next:0};
    }

    while (!result.video) {
      const offset = result.next;
      if (!Number.isSafeInteger(offset) || offset<0 || offset>=length) throw unknown();
      await checkpoint({offset});
      await guard();
      const bytes = Buffer.alloc(Math.min(chunkSize,length-offset));
      const {bytesRead} = await handle.read(bytes,0,bytes.length,offset);
      if (bytesRead!==bytes.length) throw unknown();
      await guard();
      result = await youtube.publish(url,token,{offset,bytes,length},signal);
      if (!result.video && (result.next<=offset || result.next>offset+bytesRead)) throw unknown();
    }

    const {id,privacy,channelId} = result.video;
    await checkpoint({remoteId:id,visibility:privacy,offset:length});
    if (privacy!=='private' || channelId!==post.channelId) throw unknown();
    return 'private_review';
  } finally { await handle.close(); }
}

async function changeVisibility(post,youtube,token,guard,signal) {
  const before = await youtube.getStatus(post.remoteId,token,signal);
  if (before.snippet?.channelId!==post.channelId || before.status?.privacyStatus!=='private' ||
      before.status?.publishAt || before.status?.uploadStatus!=='processed') {
    throw unknown();
  }
  await guard();
  const when = post.action==='schedule' ? futureDate(post.scheduledAt).toISOString() : null;
  const response = await youtube.updateVisibility(before,token,when,signal);
  const matches = when ? response.status?.privacyStatus==='private' &&
    +new Date(response.status.publishAt)===+new Date(when) : response.status?.privacyStatus==='public';
  if (response.id!==post.remoteId || !matches) throw unknown();
  return when ? 'scheduled' : 'published';
}

// Unknown remote writes must remain identifiable even after the Post claim expires.
export async function processPublish(job,options) {
  const {userId,postId,delivery} = job.data;
  if (![postId,userId].every(mongoose.isObjectIdOrHexString) || !Number.isSafeInteger(delivery) || delivery<1)
    throw new Error('Invalid publish delivery');
  const token = await admit(userId,'publish:'+postId+':'+delivery);
  const disposition = await runJob(job,options);
  if (disposition !== 'needs_review') await release(userId,token);
}
async function runJob(job,{youtube=createYouTube(),signal,now=()=>new Date()}={}) {
  const {userId,postId,delivery} = job.data;
  if (![postId,userId].every(mongoose.isObjectIdOrHexString) || !Number.isSafeInteger(delivery) || delivery<1) {
    throw new Error('Invalid publish delivery');
  }
  const key = {userId,_id:postId,delivery};
  const claim = randomUUID();
  const due = dueBy(now());
  const post = await Post.findOneAndUpdate({...key,...due,status:'queued',attempts:{$lt:maxAttempts}},{
    $set:{claim,claimUntil:new Date(Date.now()+claimMs),status:'uploading'},$inc:{attempts:1},
  },{returnDocument:'after'}).select('+sessionEnc');
  if (!post) return;
  const owned = () => ({...key,claim,status:{$in:['uploading','publishing']},claimUntil:{$gt:new Date()}});
  async function checkpoint(fields,unset) {
    const update = unset ? {$set:fields,$unset:unset} :
      {$set:{claimUntil:new Date(Date.now()+claimMs),...fields}};
    if (!(await Post.updateOne(owned(),update)).matchedCount) throw unknown();
    Object.assign(post,fields);
  }
  let account;
  async function guard() {
    signal?.throwIfAborted();
    const source = await sourceForPublish(userId,post.shortId);
    if (source.attribution!==post.attribution || source.short.delivery!==post.renderIdentity.delivery ||
        source.short.attemptToken!==post.renderIdentity.attemptToken) throw unknown();
    if (!await SocialAccount.exists({userId,_id:account._id,status:'connected',
      credentialVersion:account.credentialVersion,externalId:post.channelId})) throw reconnect();
    await checkpoint({});
    return source;
  }
  try {
    if (post.uploadAt && (post.visibility!=='private' || (post.action==='upload' ? post.remoteId :
      !['public','schedule'].includes(post.action) || !post.remoteId || post.visibilityDelivery!==post.delivery))) {
      throw Object.assign(new Error('Delayed uploads require private upload intent'),{code:'PRIVATE_UPLOAD_INTENT_REQUIRED'});
    }
    account = await connectedAccount(userId,post.socialAccountId);
    if (account.externalId!==post.channelId) throw reconnect();
    const token = await accessToken(account,youtube);
    const source = await guard();
    if (post.action!=='upload') await checkpoint({status:'publishing'});
    const status = post.action==='upload'
      ? await upload(post,youtube,token,guard,checkpoint,source,signal)
      : await changeVisibility(post,youtube,token,guard,signal);
    await checkpoint({status,...(status==='published' && {visibility:'public'})},
      {claim:1,claimUntil:1,error:1,nextAttemptAt:1,sessionEnc:1,sessionStarting:1});
    await audit(userId,'youtube.'+status,postId,{remoteId:post.remoteId});
  } catch (error) {
    const code = publicError(error);
    const uncertain = code==='REMOTE_OUTCOME_UNKNOWN' || post.sessionStarting || signal?.aborted ||
      (code==='PUBLISH_FAILED' && (post.sessionEnc || post.action!=='upload'));
    const retry = !uncertain && post.attempts<maxAttempts &&
      (code==='TOKEN_REFRESH_FAILED' || (code==='YOUTUBE_TEMPORARY' && post.action==='upload'));
    const status = uncertain ? 'needs_review' : retry ? 'queued' :
      code!=='PRIVATE_UPLOAD_INTENT_REQUIRED' && post.remoteId && post.action!=='upload' ? 'private_review' : 'failed';
    // Record positive retry eligibility only for a known failure on the still-owned private attempt.
    const uploadRetry = status==='failed' && post.action==='upload' && post.visibility==='private' &&
      !post.remoteId && recoverableUploadErrors.has(code) && (post.sessionEnc || post.offset===0)
      ? (post.sessionEnc ? 'resume' : 'restart') : null;
    const saved = await Post.updateOne(owned(),{
      $set:{status,error:code,...(uploadRetry && {uploadRetry}),
        ...(retry && {nextAttemptAt:new Date(Date.now()+5000*2**(post.attempts-1))})},
      $unset:{claim:1,claimUntil:1,...(!uploadRetry && {uploadRetry:1})},
    });
    if (saved.matchedCount) await audit(userId,'youtube.'+status,postId,{error:code});
    return saved.matchedCount ? status : 'needs_review';
  }
}

export async function dispatchPublish(queue,now=()=>new Date()) {
  for await (const {_id:userId} of User.find().select('_id').lean().cursor()) {
    try {
      await withAccount(userId,'dispatch', async () => {
        // Never transfer an expired remote-write claim to another worker.
        for await (const post of Post.find({userId,status:{$in:['uploading','publishing']},claimUntil:{$lte:new Date()}})
          .select('_id claim delivery').lean().cursor()) {
          const changed = await Post.updateOne({userId,_id:post._id,delivery:post.delivery,claim:post.claim,status:{$in:['uploading','publishing']},
            claimUntil:{$lte:new Date()}},{$set:{status:'needs_review',error:'REMOTE_OUTCOME_UNKNOWN'},
            $unset:{claim:1,claimUntil:1}});
          if (changed.matchedCount) await audit(userId,'youtube.needs_review',post._id,{error:'STALE_CLAIM'});
        }
        for await (const post of Post.find({userId,status:'queued',...dueBy(now())}).select('_id delivery attempts').lean().cursor()) {
          await queue.add('publish',{userId:String(userId),postId:String(post._id),delivery:post.delivery},{
            jobId:['publish',post._id,post.delivery,post.attempts].join('-'),removeOnComplete:true,removeOnFail:true,
          });
        }
      });
    } catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') throw error; }
  }
}

export async function startPublishWorker() {
  const producer = new IORedis(env.redisUrl,{maxRetriesPerRequest:1,connectTimeout:3000,commandTimeout:5000});
  const consumer = new IORedis(env.redisUrl,{maxRetriesPerRequest:null});
  const queue = new Queue(queueName,{connection:producer});
  let worker,timer,polling;
  const shutdown = new AbortController();
  const close = async () => {
    clearInterval(timer);shutdown.abort();
    try { await polling;await worker?.close();await queue.close(); }
    finally { consumer.disconnect();producer.disconnect(); }
  };
  try {
    await queue.setGlobalConcurrency(1);
    worker = new Worker(queueName,(job,_token,signal) => processPublish(job,{
      signal:signal ? AbortSignal.any([signal,shutdown.signal]) : shutdown.signal,
    }),{connection:consumer,concurrency:1});
    worker.on('error',() => console.error('Publish worker unavailable'));
    await worker.waitUntilReady();
    const poll = () => { polling ??= dispatchPublish(queue)
      .catch(() => console.error('Publish dispatch unavailable')).finally(() => { polling = undefined; }); };
    poll();timer=setInterval(poll,5000);
    return close;
  } catch (error) { await close(); throw error; }
}
