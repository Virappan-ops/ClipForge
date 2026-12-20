import { sendCode, verifyCode } from './otp.js';
import { requireRegistrationEnrollment } from './enrollment.js';
import { accountRoutes } from './settings.js';
import { recoveryRoutes } from './recovery.js';
import { z } from 'zod';
import { checkOrigin, createChallenge, googleUser } from './google.js';
import { deleteAccountForUser } from './accountDeletion.js';
import { Router } from 'express';
import { User } from '../../models/user.js';
import { createRateLimiter } from '../../middleware/rateLimit.js';
import { env } from '../../config/env.js';
import { requireAuth, requireAuthForDeletion } from '../../middleware/requireAuth.js';
import { validateBody } from '../../middleware/validateBody.js';
import { HttpError } from '../../utils/httpError.js';
import { continueLogin, issueSession, login, logout, publicUser, refresh, register } from './auth.service.js';
import { loginSchema, registerSchema } from './auth.validation.js';
import { refreshLifetimeMs } from './auth.tokens.js';

export const authRouter = Router();
const refreshCookie = {
  httpOnly: true,
  secure: env.nodeEnv === 'production',
  sameSite: 'strict',
  path: '/api/auth',
};
const authLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyMode: 'user-or-ip',
  skip: (req) => req.path === '/logout' || req.path === '/me' ||
    (req.method === 'GET' && /^\/account\/avatar\/[^/]+$/.test(req.path)),
  message: { error: { code: 'RATE_LIMITED', message: 'Too many auth requests' } },
});
const logoutLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  keyMode: 'user-or-ip',
  message: { error: { code: 'RATE_LIMITED', message: 'Too many sign-out requests' } },
});

authRouter.use(authLimiter);
authRouter.use(recoveryRoutes);
authRouter.post('/account/logout-all',requireAuth,async(req,res)=>{
  const version=req.user.sessionVersion ?? 0;
  await User.updateOne({_id:req.user.id,
    $expr:{$eq:[{$ifNull:['$sessionVersion',0]},version]}},
  {$inc:{sessionVersion:1},$unset:{resetGrant:1,resetExpiresAt:1}});
  res.clearCookie('refreshToken',refreshCookie).status(204).end();
});
authRouter.post('/account/delete', requireAuthForDeletion, validateBody(z.strictObject({
  confirm: z.literal(true),
  password: z.string().min(1).max(200).optional(),
  credential: z.string().min(1).max(8192).optional(),
})), async (req, res) => {
  const result = await deleteAccountForUser(req.user._id, {
    ...req.validatedBody,
    googleChallenge: req.cookies?.googleChallenge,
  }, {
    expectedSessionVersion: req.authenticatedSessionVersion,
  });
  res.clearCookie('refreshToken', refreshCookie).clearCookie('googleChallenge', refreshCookie);
  if (result.status === 'deleting') return res.status(202).json({ status: 'deleting' });
  return res.status(204).end();
});
authRouter.use('/account',accountRoutes);

function respondWithSession(response, session, status) {
  response.cookie('refreshToken', session.refreshToken, {
    ...refreshCookie, maxAge: refreshLifetimeMs,
  });
  response.status(status).json({ user: session.user, accessToken: session.accessToken });
}

authRouter.post('/google/challenge', async (req, res) => {
  checkOrigin(req);
  const nonce = await createChallenge();
  res.cookie('googleChallenge', nonce, { ...refreshCookie, maxAge: 300000 });
  res.set('Cache-Control', 'no-store').json({ nonce });
});
authRouter.post('/google', validateBody(z.strictObject({ credential: z.string().min(1).max(8192) })), async (req, res) => {
  checkOrigin(req);
  const user = await googleUser(req.validatedBody.credential, req.cookies?.googleChallenge);
  res.clearCookie('googleChallenge', refreshCookie);
  respondWithSession(res, await issueSession(user), 200);
});

authRouter.post('/register', validateBody(registerSchema), async (request, response) => {
  await requireRegistrationEnrollment(request.validatedBody.email);
  await sendCode(request.validatedBody.email,'register');
  response.status(202).json({sent:true});
});
const email = registerSchema.shape.email;
const code = z.string().regex(/^\d{6}$/);
authRouter.post('/register/resend', validateBody(z.strictObject({email})), async (req,res) => {
  await requireRegistrationEnrollment(req.validatedBody.email);
  await sendCode(req.validatedBody.email,'register');
  res.status(202).json({sent:true});
});
authRouter.post('/register/verify', validateBody(registerSchema.extend({code})), async (request,response) => {
  const data = request.validatedBody;
  await verifyCode(data.email,'register',data.code);
  const session = await register(data);
  respondWithSession(response, session, 201);
});

authRouter.post('/login', validateBody(loginSchema), async (request, response) => {
  const session = await login(request.validatedBody);
  if (session.challengeId) return response.set('Cache-Control','no-store').status(202).json(session);
  respondWithSession(response, session, 200);
});

const loginChallenge = z.strictObject({email,challengeId:z.string().regex(/^[a-f0-9]{32}$/)});
authRouter.post('/login/resend', validateBody(loginChallenge), async (req,res) => {
  res.set('Cache-Control','no-store').status(202).json(await continueLogin(req.validatedBody));
});
authRouter.post('/login/verify', validateBody(loginChallenge.extend({code})), async (req,res) => {
  respondWithSession(res,await continueLogin(req.validatedBody),200);
});

authRouter.post('/refresh', async (request, response) => {
  const token = request.cookies?.refreshToken;
  if (!token) throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  const session = await refresh(token);
  respondWithSession(response, session, 200);
});

authRouter.post('/logout', logoutLimiter, async (request, response) => {
  await logout(request.cookies?.refreshToken);
  response.clearCookie('refreshToken', refreshCookie).status(204).end();
});

authRouter.get('/me', requireAuth, (request, response) => {
  response.json({ user: publicUser(request.user) });
});
