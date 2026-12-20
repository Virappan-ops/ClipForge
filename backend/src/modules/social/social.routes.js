import { withAccount } from '../../services/accountLifecycle.js';
import { Router } from 'express';
import { z } from 'zod';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { Post, SocialAccount } from '../../models/social.js';
import { HttpError } from '../../utils/httpError.js';
import { beginOAuth, consumeOAuth, cookieName, cookieOptions } from './youtube.oauth.js';
import { tokenCrypto } from './tokenCrypto.js';
import { accessToken, audit, batchQueuePrivate, batchScheduleInput, cancelQueuedPost, changeInput, connectAccount, connectedAccount, disconnectAccount, missing, ownerKey,
  publicPost, publishReadiness, queuePrivate, queueVisibility, rescheduleQueuedPost, retryPrivateUpload, sourceForPublish, updateQueuedPostInput, uploadInput, upgradeAnalytics } from './publish.service.js';
import { createYouTube, unknown } from './youtube.publisher.js';
import { exportPart, packageFiles, packageInput } from './exportPackage.js';

export const socialRouter = Router();
const limiter = createRateLimiter({
  windowMs: 60000,
  limit: 90,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  keyMode: 'user-or-ip',
});
function parse(schema,body) {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new HttpError(400,'INVALID_INPUT','Check the Social Hub form and confirmations');
  return parsed.data;
}
function idParam(_req,_res,next,id) {
  return next(/^[a-f0-9]{24}$/.test(id) ? undefined : missing());
}
socialRouter.param('id',idParam);
socialRouter.use((_req,res,next) => { res.set('Cache-Control','no-store').set('Referrer-Policy','no-referrer');next(); });
socialRouter.get('/callback/youtube',limiter,async (req,res) => {
  const target = new URL('/social-hub',env.frontendOrigin);
  res.clearCookie(cookieName,cookieOptions);
  try {
    const state = await consumeOAuth(req.query.state,req.cookies[cookieName]);
    if (state.analytics) {
      target.pathname = '/analytics';
      target.searchParams.set('channel',state.analytics.id);
    }
    if (req.query.error || typeof req.query.code!=='string' || req.query.code.length>2048) {
      target.searchParams.set('connection','denied');
    } else {
      const connect = state.analytics ? upgradeAnalytics : connectAccount;
      await withAccount(state.userId,'oauth',()=>connect(state.userId,{...state,code:req.query.code}));
      target.searchParams.set('connection','connected');
    }
  } catch { target.searchParams.set('connection','failed'); }
  res.redirect(303,target.href);
});
socialRouter.use(requireAuth,limiter);
socialRouter.post('/connect/youtube',async (req,res) => {
  tokenCrypto();
  const {url,browser} = await beginOAuth(req.user._id);
  res.cookie(cookieName,browser,{...cookieOptions,maxAge:300000}).json({url});
});
socialRouter.get('/accounts',async (req,res) => {
  const rows = await SocialAccount.find({userId:req.user._id,platform:'youtube'})
    .select('displayName externalId status').sort({updatedAt:-1}).limit(50);
  res.json({accounts:rows.map(({id,displayName,externalId,status}) => ({id,displayName,externalId,status}))});
});
socialRouter.delete('/accounts/:id',async (req,res) => {
  res.json(await disconnectAccount(req.user._id,req.params.id));
});
export async function listPosts(userId) {
  const rows = await Post.find({userId,platform:'youtube'}).sort({updatedAt:-1}).limit(50).lean();
  return rows.map(publicPost);
}
const postRange = z.strictObject({
  from:z.iso.datetime(),to:z.iso.datetime(),page:z.coerce.number().int().min(0).max(1000).default(0),
});
socialRouter.get('/posts',async (req,res) => {
  if (!Object.keys(req.query).length) return res.json({posts:await listPosts(req.user._id)});
  const {from,to,page} = parse(postRange,req.query);
  const range = {$gte:new Date(from),$lt:new Date(to)};
  const span = +range.$lt - +range.$gte;
  if (span<=0 || span>43*86400000) throw new HttpError(400,'INVALID_INPUT','Choose a calendar range up to 43 days');
  const rows = await Post.find({userId:req.user._id,platform:'youtube',
    $or:[{uploadAt:range},{scheduledAt:range}]}).sort({updatedAt:-1,_id:-1}).skip(page*50).limit(51).lean();
  res.json({posts:rows.slice(0,50).map(publicPost),hasMore:rows.length>50});
});
socialRouter.get('/shorts/:id/preflight',async (req,res) => {
  const {attribution} = await sourceForPublish(req.user._id,req.params.id);
  res.json({attribution});
});
socialRouter.get('/shorts/:id/readiness',async (req,res) => {
  res.json(await publishReadiness(req.user._id,req.params.id));
});
socialRouter.post('/posts',async (req,res) => {
  const post = await queuePrivate(req.user._id,parse(uploadInput,req.body));
  res.status(202).json({post:publicPost(post)});
});
socialRouter.post('/posts/batch',async (req,res) => {
  res.status(202).json(await batchQueuePrivate(req.user._id,parse(batchScheduleInput,req.body)));
});
socialRouter.patch('/posts/:id',async (req,res) => {
  const post = await rescheduleQueuedPost(req.user._id,req.params.id,parse(updateQueuedPostInput,req.body));
  res.json({post:publicPost(post)});
});
socialRouter.post('/posts/:id/cancel',async (req,res) => {
  const post = await cancelQueuedPost(req.user._id,req.params.id);
  res.json({post:publicPost(post)});
});
socialRouter.post('/posts/:id/retry',async (req,res) => {
  const post = await retryPrivateUpload(req.user._id,req.params.id);
  res.status(202).json({post:publicPost(post)});
});
socialRouter.post('/posts/:id/visibility',async (req,res) => {
  const post = await queueVisibility(req.user._id,req.params.id,parse(changeInput,req.body));
  res.status(202).json({post:publicPost(post)});
});

socialRouter.post('/posts/:id/reconcile',async (req,res) => {
  const userId = req.user._id;
  const key = {...ownerKey(userId,req.params.id),status:{$in:['needs_review','scheduled']}};
  const row = await Post.findOne(key).select('+sessionEnc');
  if (!row) throw missing();
  const youtube = createYouTube();
  const account = await connectedAccount(userId,row.socialAccountId);
  if (account.externalId!==row.channelId) throw unknown();
  const token = await accessToken(account,youtube);
  let id = row.remoteId;
  if (!id && row.sessionEnc) {
    const url = tokenCrypto().open(row.sessionEnc,userId,row.id,'upload-session');
    const backed = await youtube.probe(url,token,row.renderIdentity.size);
    id = backed.video?.id;
  }
  if (!id) throw unknown();
  const video = await youtube.getStatus(id,token);
  if (video.snippet?.channelId!==row.channelId) throw unknown();
  const {privacyStatus,publishAt} = video.status ?? {};
  if (!['private','public'].includes(privacyStatus)) throw unknown();
  const status = privacyStatus==='public' ? 'published' : publishAt ? 'scheduled' : 'private_review';
  const updated = await Post.findOneAndUpdate({...key,status:row.status,delivery:row.delivery},
    {$set:{status,remoteId:id,visibility:privacyStatus,scheduledAt:publishAt ?? null,offset:row.renderIdentity.size},
      $unset:{sessionEnc:1,sessionStarting:1,error:1}},{returnDocument:'after'});
  if (!updated) throw missing();
  await audit(userId,'youtube.reconciled',row.id,{status,remoteId:id});
  res.json({post:publicPost(updated)});
});

const packaging = new Set();
socialRouter.post('/shorts/:id/package/:part',async (req,res) => {
  const {part,id} = req.params;
  if (!['manifest',...packageFiles].includes(part)) throw missing();
  const input = parse(packageInput,req.body);
  if (part!=='thumbnail.png') return exportPart(req.user._id,id,part,input,res);
  const owner = String(req.user._id);
  if (packaging.size>=2 || packaging.has(owner)) throw new HttpError(429,'PACKAGE_BUSY','Wait for thumbnail generation');
  packaging.add(owner);
  try { return await exportPart(req.user._id,id,part,input,res); }
  finally { packaging.delete(owner); }
});
