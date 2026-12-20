import { ownedJob, withAccount } from '../services/accountLifecycle.js';
import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import IORedis from 'ioredis';
import { env } from '../config/env.js';
import { Metric, Post, SocialAccount } from '../models/social.js';
import { User } from '../models/user.js';
import { accessToken, connectedAccount } from '../modules/social/publish.service.js';
import { createYouTube } from '../modules/social/youtube.publisher.js';
import { accountEnabled, accountScope, dayMs, disableAnalytics, generationOf, postScope, purgeAnalytics, verifiedAt }
  from '../modules/analytics/analytics.service.js';
import { analyticsClient, pacificDate } from '../modules/analytics/youtube.analytics.js';

const queueName = 'clipforge-metrics';
const accountCheckMs = 7*dayMs;
const statuses = ['published','scheduled'];
const safeErrors = ['RECONNECT_REQUIRED','CREDENTIAL_UNAVAILABLE','ANALYTICS_QUOTA','ANALYTICS_TEMPORARY',
  'ANALYTICS_UNAVAILABLE','TOKEN_REFRESH_FAILED','YOUTUBE_TEMPORARY','YOUTUBE_QUOTA'];

function dueWork(post,generation,now) {
  const state = post.analytics ?? {};
  if (state.claimUntil>now || state.retryAt>now) return null;
  if (!verifiedAt(post,generation,now)) {
    return post.status==='published' || (post.scheduledAt && post.scheduledAt<=now) ? 'verify' : null;
  }
  if (state.manual?.generation===generation && !state.manual.done) return 'manual-'+state.manual.id;
  const age = +now-+post.publishedAt;
  if (state.h48!==generation && age>=2*dayMs) return 'h48';
  if (state.d7!==generation && age>=7*dayMs) return 'd7';
  if (+now-+new Date(state.publicationCheckedAt)>=14*dayMs) return 'verify';
  return null;
}

const accountKey = account=>({userId:account.userId,_id:account._id,status:'connected',analyticsEnabled:true,
  analyticsGeneration:account.analyticsGeneration ?? null,credentialVersion:account.credentialVersion});

export async function dispatchMetrics(queue,now=new Date()) {
  for await (const {_id:userId} of User.find().select('_id').lean().cursor()) {
    try {
      await withAccount(userId,'dispatch', async () => {
        for await (const account of SocialAccount.find({userId,platform:'youtube',analyticsPurgePending:true}).lean().cursor()) {
          await purgeAnalytics(account);
        }
        for await (const account of SocialAccount.find({userId,platform:'youtube',analyticsEnabled:true}).lean().cursor()) {
          if (!accountEnabled(account)) {
            await disableAnalytics(account).catch(error=>{if(error.code!=='ANALYTICS_CHANGED') throw error;});
            continue;
          }
          const generation = generationOf(account);
          if (account.analyticsPullAfter>now) continue;
          const delivery = {userId:String(userId),accountId:String(account._id),generation};
          if (!account.analyticsCheckedAt || +now-+account.analyticsCheckedAt>=accountCheckMs) {
            if (account.analyticsCheckAfter>now) continue;
            await queue.add('check',delivery,{jobId:['metrics-check',account._id,generation].join('-'),
              removeOnComplete:true,removeOnFail:true});
            continue;
          }
          for await (const post of Post.find({...postScope(account),status:{$in:statuses},
            remoteId:{$type:'string'}}).lean().cursor()) {
            const kind = dueWork(post,generation,now);
            if (kind) await queue.add('pull',{...delivery,postId:String(post._id),kind},{
              jobId:['metrics',post._id,generation,kind].join('-'),removeOnComplete:true,removeOnFail:true});
          }
        }
      });
    } catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') throw error; }
  }
}

export const processMetric = ownedJob('metricsWorker', runJob);
async function runJob(job,{youtube=createYouTube(),report=analyticsClient(),now=new Date()}={}) {
  const {userId,accountId,generation,postId,kind} = job.data;
  const account = await connectedAccount(userId,accountId);
  if (!accountEnabled(account) || generationOf(account)!==generation || account.analyticsPullAfter>now) return;
  if (job.name==='check') {
    try {
      const token = await accessToken(account,youtube,{analytics:true,force:true});
      if ((await youtube.channel(token)).externalId!==account.externalId) {
        await disableAnalytics(account);
        return;
      }
      await SocialAccount.updateOne(accountKey(account),{$set:{analyticsCheckedAt:now},$unset:{analyticsCheckAfter:1}});
    } catch (error) {
      if (error.code==='RECONNECT_REQUIRED') await disableAnalytics(account);
      else await SocialAccount.updateOne(accountKey(account),{$set:{
        analyticsCheckAfter:new Date(+now+Math.max(3600000,error.details?.retryMs ?? 0)),
      }});
    }
    return;
  }
  const scope = {...postScope(account),_id:postId,status:{$in:statuses}};
  const post = await Post.findOne(scope).lean();
  if (!post || dueWork(post,generation,now)!==kind) return;
  const claim = randomUUID();
  const attempts = post.analytics?.workKey===kind ? (post.analytics.attempts ?? 0)+1 : 1;
  const identity = {...scope,remoteId:post.remoteId,publishedAt:post.publishedAt ?? null};
  const acquired = await Post.updateOne({...identity,
    'analytics.claim':post.analytics?.claim ?? null,
    'analytics.workKey':post.analytics?.workKey ?? null,
    'analytics.attempts':post.analytics?.attempts ?? null,
    ...(kind.startsWith('manual-') && {'analytics.manual.id':kind.slice(7),'analytics.manual.done':{$ne:true}}),
    ...(['h48','d7'].includes(kind) && {['analytics.'+kind]:{$ne:generation}}),
  },{$set:{'analytics.claim':claim,'analytics.claimUntil':new Date(+now+90000),
    'analytics.workKey':kind,'analytics.attempts':attempts}});
  if (!acquired.modifiedCount) return;
  const held = {...postScope(account),_id:postId,remoteId:post.remoteId,'analytics.claim':claim};
  const finish = (fields={},unset={})=>Post.updateOne(held,{$set:{...fields},$unset:{
    'analytics.claim':1,'analytics.claimUntil':1,...unset}});
  const complete = kind.startsWith('manual-') ? {'analytics.manual.done':true} : {['analytics.'+kind]:generation};
  try {
    const token = await accessToken(account,youtube,{analytics:true});
    const video = await youtube.getStatus(post.remoteId,token);
    if (video.id!==post.remoteId || video.snippet?.channelId!==account.externalId ||
        video.status?.privacyStatus!=='public' || !video.snippet?.publishedAt ||
        !Number.isFinite(Date.parse(video.snippet.publishedAt)) || Date.parse(video.snippet.publishedAt)>+now) {
      await finish({'analytics.error':'PUBLICATION_UNVERIFIED','analytics.retryAt':new Date(+now+3600000)},
        {publishedAt:1,'analytics.publicationGeneration':1,'analytics.publicationCheckedAt':1});
      return;
    }
    if (!await SocialAccount.exists(accountKey(account))) return;
    if (kind==='verify') {
      await finish({publishedAt:new Date(video.snippet.publishedAt),'analytics.publicationGeneration':generation,
        'analytics.publicationCheckedAt':now},
        {'analytics.error':1,'analytics.retryAt':1,'analytics.workKey':1,'analytics.attempts':1});
      return;
    }
    if (+post.publishedAt!==Date.parse(video.snippet.publishedAt)) {
      await finish({'analytics.error':'PUBLICATION_CHANGED','analytics.retryAt':new Date(+now+3600000)},
        {publishedAt:1,'analytics.publicationGeneration':1,'analytics.publicationCheckedAt':1});
      return;
    }
    const metricKey = {...accountScope(account),pullKey:post.remoteId+'-'+kind};
    const snapshot = await Metric.findOneAndUpdate(metricKey,{$setOnInsert:{...metricKey,postId,
      remoteId:post.remoteId,source:'actual',availability:'pending',expiresAt:new Date(+now+30*dayMs)}},
    {upsert:true,returnDocument:'after'});
    // Deletion removes the pending row. Completion never recreates a removed row.
    if (!await SocialAccount.exists(accountKey(account))) {
      await Metric.deleteOne({...metricKey,_id:snapshot._id,availability:'pending'});
      return;
    }
    if (snapshot.availability==='pending') {
      const startDate = pacificDate(post.publishedAt);
      const milestoneDays = {h48:2,d7:7}[kind];
      const endDate = pacificDate(milestoneDays ? new Date(+post.publishedAt+milestoneDays*dayMs) : now);
      const data = await report(token,post.remoteId,startDate,endDate);
      if (!await SocialAccount.exists(accountKey(account)) || !await Post.exists(held)) return;
      await Metric.updateOne({...metricKey,_id:snapshot._id,availability:'pending'},{$set:{
        ...data,startDate,endDate,pulledAt:now,expiresAt:new Date(+now+30*dayMs),
      }});
    }
    await finish({...complete,'analytics.publicationCheckedAt':now},
      {'analytics.error':1,'analytics.retryAt':1,'analytics.workKey':1,'analytics.attempts':1});
  } catch (error) {
    if (error.code==='RECONNECT_REQUIRED') {
      await disableAnalytics(account).catch(failure=>{if(failure.code!=='ANALYTICS_CHANGED') throw failure;});
    }
    const transient = ['TOKEN_REFRESH_FAILED','ANALYTICS_TEMPORARY','ANALYTICS_QUOTA','YOUTUBE_TEMPORARY','YOUTUBE_QUOTA'].includes(error.code);
    const retry = transient && attempts<3;
    const delay = Math.max(error.details?.retryMs ?? 0,(error.code?.includes('QUOTA') ? 3600000 : 60000)*2**(attempts-1));
    if (error.code?.includes('QUOTA')) {
      await SocialAccount.updateOne(accountKey(account),{$max:{analyticsPullAfter:new Date(+now+delay)}});
    }
    await finish({'analytics.error':safeErrors.includes(error.code) ? error.code : 'ANALYTICS_FAILED',
      ...(retry || kind==='verify' ? {'analytics.retryAt':new Date(+now+(retry ? delay : dayMs))} : complete)},
    retry ? {} : {'analytics.workKey':1,'analytics.attempts':1});
  } finally {
    await Post.updateOne(held,{$unset:{'analytics.claim':1,'analytics.claimUntil':1}});
  }
}

export async function startMetricsWorker() {
  const producer = new IORedis(env.redisUrl,{maxRetriesPerRequest:1,commandTimeout:5000});
  const consumer = new IORedis(env.redisUrl,{maxRetriesPerRequest:null});
  const queue = new Queue(queueName,{connection:producer});
  let worker,timer,polling;
  const close = async ()=>{
    clearInterval(timer);
    try { await polling; await worker?.close(); await queue.close(); }
    finally { producer.disconnect(); consumer.disconnect(); }
  };
  try {
    await queue.setGlobalConcurrency(1);
    worker = new Worker(queueName,job=>processMetric(job),{connection:consumer,concurrency:1});
    worker.on('error',()=>console.error('Metrics worker unavailable'));
    await worker.waitUntilReady();
    const poll = ()=>{ polling ??= dispatchMetrics(queue).catch(()=>console.error('Metrics dispatch unavailable'))
      .finally(()=>{polling=undefined;}); };
    poll();
    timer = setInterval(poll,30000);
    return close;
  } catch (error) { await close(); throw error; }
}
