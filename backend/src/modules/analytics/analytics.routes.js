import { Router } from 'express';
import { requireAuth } from '../../middleware/requireAuth.js';
import { missing } from '../social/publish.service.js';
import { beginOAuth, cookieName, cookieOptions } from '../social/youtube.oauth.js';
import { channelReport, disableAnalytics, manualRefresh, ownedChannel } from './analytics.service.js';

export const analyticsRouter = Router();
analyticsRouter.param('id',(_req,_res,next,id)=>next(/^[a-f0-9]{24}$/.test(id) ? undefined : missing()));
analyticsRouter.use(requireAuth,(_req,res,next)=>{res.set('Cache-Control','no-store');next();});
analyticsRouter.get('/channels/:id',async(req,res)=>{
  res.json(await channelReport(req.user._id,req.params.id));
});
analyticsRouter.post('/channels/:id/consent',async(req,res)=>{
  const account = await ownedChannel(req.user._id,req.params.id);
  if (account.status!=='connected') throw missing();
  const {url,browser} = await beginOAuth(req.user._id,{analytics:{
    id:String(account._id),channelId:account.externalId,credentialVersion:account.credentialVersion,
    analyticsGeneration:account.analyticsGeneration,
  }});
  res.cookie(cookieName,browser,{...cookieOptions,maxAge:300000}).json({url});
});
analyticsRouter.post('/posts/:id/refresh',async(req,res)=>{
  res.status(202).json(await manualRefresh(req.user._id,req.params.id));
});
analyticsRouter.delete('/channels/:id/snapshots',async(req,res)=>{
  await disableAnalytics(await ownedChannel(req.user._id,req.params.id));
  res.status(204).end();
});
