import { isIP } from 'node:net';
import { z } from 'zod';

export function validateProductionSettings(settings = process.env) {
  if (settings.NODE_ENV !== 'production') return [];
  const required = name => {
    if (!settings[name]?.trim()) throw new Error(`Production requires ${name}`);
    return settings[name];
  };
  const url = (name, protocols, origin = false) => {
    let value;
    try { value = new URL(required(name)); } catch { throw new Error(`Invalid production ${name}`); }
    if (!protocols.includes(value.protocol) || (origin && (value.origin !== settings[name] || value.username || value.password))) {
      throw new Error(`Unsafe production ${name}`);
    }
    return value;
  };
  url('FRONTEND_ORIGIN', ['https:'], true);
  const api = url('API_PUBLIC_ORIGIN', ['https:'], true);
  url('MONGO_URI', ['mongodb:', 'mongodb+srv:']);
  const redis = url('REDIS_URL', ['redis:', 'rediss:']);
  if (!['', '/', '/0'].includes(redis.pathname)) throw new Error('Production GPU coordination requires REDIS_URL database 0');
  const engine = url('AI_ENGINE_URL', ['http:', 'https:']);
  if (engine.username || engine.password || engine.search || engine.hash || !['', '/'].includes(engine.pathname)) {
    throw new Error('AI_ENGINE_URL must be a private service base URL without credentials, path, query or fragment');
  }
  required('MEDIA_ROOT'); required('MEDIA_SCRATCH_ROOT');
  for (const name of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET']) {
    if (Buffer.byteLength(required(name)) < 32) throw new Error(`${name} must contain at least 32 bytes`);
  }
  if (settings.JWT_ACCESS_SECRET === settings.JWT_REFRESH_SECRET) throw new Error('JWT secrets must be independent');
  if ((settings.ENROLLMENT_MODE || 'restricted') !== 'restricted') throw new Error('Production pilot requires restricted enrollment');
  const emails = (settings.ENROLLMENT_EMAILS || '').split(',').map(value => value.trim()).filter(Boolean);
  if (emails.some(value => !z.email().safeParse(value).success)) throw new Error('ENROLLMENT_EMAILS requires exact email addresses');
  if (settings.ALLOW_URL_DOWNLOAD && settings.ALLOW_URL_DOWNLOAD !== 'false') throw new Error('Production pilot requires ALLOW_URL_DOWNLOAD=false');
  for (const name of ['MAX_UPLOAD_MB', 'MAX_SOURCE_DURATION_SECONDS', 'MAX_ACCOUNT_OPERATIONS', 'MIN_MEDIA_FREE_MB',
    'ENHANCED_ANALYSIS_PER_DAY', 'UPLOAD_REQUESTS_PER_HOUR', 'ANALYSIS_REQUESTS_PER_HOUR', 'RENDER_REQUESTS_PER_HOUR',
    'GEMINI_REQUESTS_PER_MINUTE', 'GEMINI_MAX_OUTPUT_TOKENS']) {
    if (settings[name] && (!Number.isSafeInteger(Number(settings[name])) || Number(settings[name]) < 1 || Number(settings[name]) > 1000000)) {
      throw new Error(`${name} must be a positive bounded integer for the production pilot`);
    }
  }
  for (const entry of (settings.TRUST_PROXY || '').split(',').map(value => value.trim()).filter(Boolean)) {
    const [ip, prefix, extra] = entry.split('/');
    const family = isIP(ip);
    if (!family || extra !== undefined || (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128)))) {
      throw new Error('TRUST_PROXY requires explicit IP addresses or bounded CIDRs');
    }
  }
  const unavailable = [];
  if (settings.GOOGLE_CLIENT_ID || settings.GOOGLE_CLIENT_SECRET) {
    required('GOOGLE_CLIENT_ID'); required('GOOGLE_CLIENT_SECRET');
    const callback = url('GOOGLE_REDIRECT_URI', ['https:']);
    if (callback.origin !== api.origin || callback.pathname !== '/api/social/callback/youtube' || callback.username || callback.password || callback.search || callback.hash) {
      throw new Error('GOOGLE_REDIRECT_URI must match API_PUBLIC_ORIGIN and the exact YouTube callback path');
    }
    const encoded = required('TOKEN_ENC_KEY');
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('TOKEN_ENC_KEY must be base64-encoded 32 bytes');
  } else unavailable.push('YouTube OAuth/publishing');
  if (!settings.GOOGLE_LOGIN_CLIENT_ID) unavailable.push('Google Sign-In');
  else if (settings.VITE_GOOGLE_LOGIN_CLIENT_ID && settings.GOOGLE_LOGIN_CLIENT_ID !== settings.VITE_GOOGLE_LOGIN_CLIENT_ID) {
    throw new Error('Configured Google Sign-In frontend/backend client IDs differ');
  }
  if (settings.SMTP_HOST || settings.SMTP_USER || settings.SMTP_PASS || settings.EMAIL_FROM) {
    for (const name of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM', 'SMTP_PORT', 'SMTP_SECURE']) required(name);
    const port = Number(settings.SMTP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !['true', 'false'].includes(settings.SMTP_SECURE) ||
        (port === 587 && settings.SMTP_SECURE === 'true')) throw new Error('Invalid production SMTP transport settings');
  } else unavailable.push('SMTP-dependent OTP/registration/recovery');
  // Gemini credentials belong to the private engine; startup is not an inference proof.
  return unavailable;
}
