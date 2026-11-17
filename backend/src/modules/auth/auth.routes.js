import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { env } from '../../config/env.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { validateBody } from '../../middleware/validateBody.js';
import { HttpError } from '../../utils/httpError.js';
import { login, logout, publicUser, refresh, register } from './auth.service.js';
import { loginSchema, registerSchema } from './auth.validation.js';
import { refreshLifetimeMs } from './auth.tokens.js';

export const authRouter = Router();
const refreshCookie = {
  httpOnly: true,
  secure: env.nodeEnv === 'production',
  sameSite: 'strict',
  path: '/api/auth',
};
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  message: { error: { code: 'RATE_LIMITED', message: 'Too many auth requests' } },
});

authRouter.use(authLimiter);

function respondWithSession(response, session, status) {
  response.cookie('refreshToken', session.refreshToken, {
    ...refreshCookie, maxAge: refreshLifetimeMs,
  });
  response.status(status).json({ user: session.user, accessToken: session.accessToken });
}

authRouter.post('/register', validateBody(registerSchema), async (request, response) => {
  const session = await register(request.validatedBody);
  respondWithSession(response, session, 201);
});

authRouter.post('/login', validateBody(loginSchema), async (request, response) => {
  const session = await login(request.validatedBody);
  respondWithSession(response, session, 200);
});

authRouter.post('/refresh', async (request, response) => {
  const token = request.cookies?.refreshToken;
  if (!token) throw new HttpError(401, 'INVALID_REFRESH_TOKEN', 'Invalid refresh token');
  const session = await refresh(token);
  respondWithSession(response, session, 200);
});

authRouter.post('/logout', async (request, response) => {
  await logout(request.cookies?.refreshToken);
  response.clearCookie('refreshToken', refreshCookie).status(204).end();
});

authRouter.get('/me', requireAuth, (request, response) => {
  response.json({ user: publicUser(request.user) });
});
