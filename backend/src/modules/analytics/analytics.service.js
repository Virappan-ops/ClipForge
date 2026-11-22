import { randomUUID } from 'node:crypto';
import { Metric, Post, SocialAccount } from '../../models/social.js';
import { Short } from '../../models/shorts.js';
import { Moment } from '../../models/media.js';
import { HttpError } from '../../utils/httpError.js';
import { hasAnalyticsScopes, missing, ownerKey } from '../social/publish.service.js';

export const dayMs = 86400000;
export const cooldownMs = 15*60000;
export const accountEnabled = account=>account?.status==='connected' && account.analyticsEnabled===true &&
  hasAnalyticsScopes(account.scopes);
export const generationOf = account=>account.analyticsGeneration ?? 0;
export const verifiedAt = (post,generation,now=new Date())=>post.analytics?.publicationGeneration===generation &&
  +now-+new Date(post.analytics.publicationCheckedAt)>=0 &&
  +now-+new Date(post.analytics.publicationCheckedAt)<30*dayMs ? post.publishedAt : null;
export const accountScope = account=>({userId:account.userId,accountId:account._id,
  channelId:account.externalId,generation:generationOf(account)});
export const postScope = account=>({userId:account.userId,socialAccountId:account._id,
  channelId:account.externalId,platform:'youtube'});

export async function ownedChannel(userId,id) {
  const account = await SocialAccount.findOne({...ownerKey(userId,id),platform:'youtube'}).lean();
  if (!account) throw missing();
  return account;
}

export async function disableAnalytics(account) {
  const next = await SocialAccount.findOneAndUpdate({
    ...ownerKey(account.userId,account._id),analyticsGeneration:account.analyticsGeneration ?? null,
    credentialVersion:account.credentialVersion,
  },{$set:{analyticsEnabled:false,analyticsPurgePending:true},$inc:{analyticsGeneration:1},
    $unset:{analyticsCheckedAt:1}},{returnDocument:'after'});
  if (!next) throw new HttpError(409,'ANALYTICS_CHANGED','Channel changed. Reload and retry.');
  await purgeAnalytics(next);
}

export async function purgeAnalytics(account) {
  const generation = generationOf(account)-1;
  await Metric.deleteMany({userId:account.userId,accountId:account._id,
    $or:[{generation:{$lte:generation}},{generation:{$exists:false}}]});
  await Post.updateMany({...postScope(account),'analytics.publicationGeneration':{$lte:generation}},
    {$unset:{publishedAt:1,'analytics.publicationGeneration':1}});
  await SocialAccount.updateOne({userId:account.userId,_id:account._id,analyticsGeneration:generation+1},
    {$unset:{analyticsPurgePending:1}});
}

export async function manualRefresh(userId,id,now=new Date()) {
  const post = await Post.findOne({...ownerKey(userId,id),platform:'youtube'}).lean();
  if (!post) throw missing();
  const account = await ownedChannel(userId,post.socialAccountId);
  if (!accountEnabled(account) || account.externalId!==post.channelId) {
    throw new HttpError(409,'ANALYTICS_CONSENT_REQUIRED','Enable Analytics for this channel');
  }
  const generation = generationOf(account);
  if (!['scheduled','published'].includes(post.status) || !verifiedAt(post,generation,now) || !post.remoteId) {
    throw new HttpError(409,'PUBLICATION_PENDING','Public publication verification is pending');
  }
  const key = {...postScope(account),_id:id,publishedAt:post.publishedAt,remoteId:post.remoteId};
  const manual = {id:randomUUID(),generation,requestedAt:now};
  const saved = await Post.findOneAndUpdate({...key,$or:[
    {'analytics.manual.generation':{$ne:generation}},
    {'analytics.manual.done':true,'analytics.manual.requestedAt':{$lte:new Date(+now-cooldownMs)}},
  ]},{$set:{'analytics.manual':manual}},{returnDocument:'after'}).lean();
  if (saved) return {pullId:manual.id,status:'queued'};
  const current = (await Post.findOne(key).lean())?.analytics?.manual;
  if (current && !current.done) return {pullId:current.id,status:'queued'};
  throw new HttpError(429,'REFRESH_COOLDOWN','Refresh is temporarily on cooldown',
    {retryAt:new Date(+new Date(current?.requestedAt ?? now)+cooldownMs)});
}

export async function channelReport(userId,id,now=new Date()) {
  const account = await ownedChannel(userId,id);
  const channel = {id:account._id,name:account.displayName,enabled:accountEnabled(account)};
  if (!channel.enabled) return {channel,rows:[]};
  const scope = postScope(account);
  const posts = await Post.find({...scope,status:{$in:['published','scheduled','private_review']},remoteId:{$type:'string'}})
    .sort({publishedAt:-1,_id:1}).lean();
  const shorts = await Short.find({userId,_id:{$in:posts.map(post=>post.shortId)}}).select('momentId').lean();
  const moments = await Moment.find({userId,_id:{$in:shorts.map(short=>short.momentId)}}).select('category').lean();
  const categories = new Map(moments.map(moment=>[String(moment._id),moment.category]));
  const shortCategories = new Map(shorts.map(short=>[String(short._id),categories.get(String(short.momentId))]));
  const metrics = await Metric.aggregate([
    {$match:{...accountScope(account),userId:account.userId,source:'actual',expiresAt:{$gt:now},
      availability:{$in:['available','unavailable']},postId:{$in:posts.map(post=>post._id)}}},
    {$sort:{pulledAt:-1,_id:-1}},
    {$group:{_id:'$remoteId',snapshot:{$first:'$$ROOT'}}},
  ]);
  const latest = new Map(metrics.map(({_id,snapshot})=>[_id,snapshot]));
  const current = await ownedChannel(userId,id);
  if (!accountEnabled(current) || generationOf(current)!==generationOf(account)) return {channel:{...channel,enabled:false},rows:[]};
  const seen = new Set();
  const rows = posts.flatMap(post=>{
    if (seen.has(post.remoteId)) return [];
    seen.add(post.remoteId);
    const publishedAt = post.status!=='private_review' && verifiedAt(post,generationOf(account),now);
    const metric = publishedAt && latest.get(post.remoteId);
    const snapshot = metric ? {
      availability:metric.availability,pulledAt:metric.pulledAt,startDate:metric.startDate,endDate:metric.endDate,
      availableThrough:metric.availableThrough,views:metric.views,avgViewDuration:metric.avgViewDuration,
      avgViewPct:metric.avgViewPct,subsGained:metric.subsGained,source:metric.source,
      stale:Boolean(post.analytics?.error) || +now-+metric.pulledAt>dayMs,
    } : null;
    return [{id:post._id,title:post.title,category:shortCategories.get(String(post.shortId)) ?? null,
      publishedAt:publishedAt ?? null,publication:publishedAt ? 'verified' :
        post.status==='private_review' ? 'private' : 'pending',
      refreshPending:post.analytics?.manual?.generation===generationOf(account) && !post.analytics.manual.done,
      error:post.analytics?.error,snapshot}];
  });
  return {channel,rows};
}
