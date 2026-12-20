import bcrypt from 'bcrypt';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/requireAuth.js';
import { validateBody } from '../../middleware/validateBody.js';
import { User } from '../../models/user.js';
import { HttpError } from '../../utils/httpError.js';
import { registerSchema, loginSchema } from './auth.validation.js';
import { publicUser } from './auth.service.js';
import { sendCode,verifyCode } from './otp.js';

import { avatarRoutes } from './avatar.js';

export const accountRoutes=Router();
accountRoutes.use(requireAuth);
accountRoutes.use(avatarRoutes());
accountRoutes.post('/name',validateBody(registerSchema.pick({name:true})),async(req,res)=>{
  const user=await User.findOneAndUpdate({_id:req.user.id},{$set:{name:req.validatedBody.name}},
    {returnDocument:'after',projection:'+googleSubject'});
  res.json({user:publicUser(user)});
});
accountRoutes.post('/password',validateBody(z.strictObject({current:loginSchema.shape.password,password:registerSchema.shape.password})),async(req,res)=>{
  const user=await User.findOne({_id:req.user.id,googleSubject:{$exists:false}}).select('+passwordHash');
  if(!user?.passwordHash || !await bcrypt.compare(req.validatedBody.current,user.passwordHash))
    throw new HttpError(400,'INVALID_PASSWORD','Current password is incorrect');
  const hash=await bcrypt.hash(req.validatedBody.password,12);
  const result=await User.updateOne({_id:user.id,passwordHash:user.passwordHash},
    {$set:{passwordHash:hash},$inc:{sessionVersion:1},$unset:{resetGrant:1,resetExpiresAt:1}});
  if(!result.modifiedCount) throw new HttpError(409,'PASSWORD_CHANGED','Password already changed');
  res.sendStatus(204);
});
accountRoutes.post('/verify/send',async(req,res)=>{
  await sendCode(req.user.email,'account:'+req.user.id);
  res.status(202).json({sent:true});
});
accountRoutes.post('/verify',validateBody(z.strictObject({code:z.string().regex(/^\d{6}$/)})),async(req,res)=>{
  await verifyCode(req.user.email,'account:'+req.user.id,req.validatedBody.code);
  const user=await User.findOneAndUpdate({_id:req.user.id,email:req.user.email},{$set:{emailVerifiedAt:new Date()}},
    {returnDocument:'after',projection:'+googleSubject'});
  res.json({user:publicUser(user)});
});
