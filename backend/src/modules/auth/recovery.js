import { withAccount } from '../../services/accountLifecycle.js';
import bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { validateBody } from '../../middleware/validateBody.js';
import { User } from '../../models/user.js';
import { HttpError } from '../../utils/httpError.js';
import { sendCode, verifyCode } from './otp.js';
import { hashToken } from './auth.tokens.js';
import { registerSchema } from './auth.validation.js';

export const recoveryRoutes = Router();
const { email, password } = registerSchema.shape;
const invalid = () => new HttpError(400,'INVALID_RECOVERY','Invalid or expired password recovery');
async function passwordAccount(email) {
  return User.findOne({ deletionState:{$exists:false}, email, passwordHash:{ $type:'string' }, googleSubject:{ $exists:false } });
}
function purpose(user) {
  return 'reset:'+(user ? user.id+':'+(user.sessionVersion ?? 0) : 'unavailable');
}
recoveryRoutes.post('/forgot',validateBody(z.strictObject({ email })),async (req,res)=>{
  const { email } = req.validatedBody;
  const user = await passwordAccount(email);
  const send = account => sendCode(email,purpose(account),'',{deliver:Boolean(account),cooldownPurpose:'password-recovery',genericDelivery:true});
  if (!user) await send(null);
  else {
    try { await withAccount(user.id,'recovery-email',()=>send(user)); }
    catch (error) { if (error.code !== 'ACCOUNT_UNAVAILABLE') throw error; await send(null); }
  }
  res.status(202).json({sent:true});
});
recoveryRoutes.post('/forgot/verify',validateBody(z.strictObject({ email,code:z.string().regex(/^\d{6}$/) })),async (req,res)=>{
  const { email,code } = req.validatedBody;
  const user = await passwordAccount(email);
  if (!user) throw invalid();
  await verifyCode(email,purpose(user),code);
  const grant=randomBytes(32).toString('hex');
  const result=await User.updateOne({ deletionState:{$exists:false}, _id:user._id, $expr:{ $eq:[{ $ifNull:['$sessionVersion',0] },user.sessionVersion ?? 0] } },
    { $set:{resetGrant:hashToken('reset:'+grant), resetExpiresAt:new Date(Date.now()+300000)} });
  if (!result.matchedCount) throw invalid();
  res.set('Cache-Control','no-store').json({ grant });
});
recoveryRoutes.post('/reset',validateBody(z.strictObject({email,password,grant:z.string().regex(/^[0-9a-f]{64}$/)})),async(req,res)=>{
  const {email,password,grant}=req.validatedBody;
  const filter={deletionState:{$exists:false},email,googleSubject:{$exists:false},resetGrant:hashToken('reset:'+grant)};
  const user=await User.findOne({...filter,resetExpiresAt:{$gt:new Date()}}).select('_id');
  if (!user) throw invalid();
  const passwordHash=await bcrypt.hash(password,12);
  const result=await User.updateOne({...filter,_id:user._id,resetExpiresAt:{$gt:new Date()}},
    {$set:{passwordHash,emailVerifiedAt:new Date()},$inc:{sessionVersion:1},$unset:{resetGrant:1,resetExpiresAt:1}});
  if (!result.matchedCount) throw invalid();
  res.status(204).end();
});
