import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import { isIP } from 'node:net';

config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

function requiredUrl(name, fallback, protocols) {
  const value = process.env[name] || fallback;
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a valid URL`); }
  if (!protocols.includes(url.protocol)) {
    throw new Error(`${name} must use ${protocols.join(' or ')}`);
  }
  return value;
}

function port(name, fallback) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be a port from 1 to 65535`);
  }
  return value;
}

function secret(name) {
  const value = process.env[name];
  if (!value || Buffer.byteLength(value, 'utf8') < 32) {
    throw new Error(`${name} must contain at least 32 bytes`);
  }
  return value;
}

function proxyAddresses() {
  const entries = (process.env.TRUST_PROXY || '').split(',').map(s => s.trim()).filter(Boolean);
  for (const entry of entries) {
    const [ip, prefix, extra] = entry.split('/');
    const family = isIP(ip);
    if (!family || extra !== undefined || (prefix !== undefined &&
      (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > (family === 4 ? 32 : 128)))) {
      throw new Error('TRUST_PROXY requires explicit IP addresses or bounded CIDRs');
    }
  }
  return entries.length ? entries : false;
}

const host = process.env.API_HOST || '127.0.0.1';
if (!isIP(host) && host !== 'localhost') throw new Error('API_HOST must be an IP address or localhost');
const frontendOrigin = requiredUrl('FRONTEND_ORIGIN', 'http://127.0.0.1:5173', ['http:', 'https:']);
if (new URL(frontendOrigin).origin !== frontendOrigin ||
    (process.env.NODE_ENV === 'production' && !frontendOrigin.startsWith('https://'))) {
  throw new Error('FRONTEND_ORIGIN must be an exact origin, using HTTPS in production');
}
const analysisDefaultProvider = process.env.ANALYSIS_DEFAULT_PROVIDER || (process.env.NODE_ENV === 'production' ? 'gemini' : 'ollama');
if (!['ollama', 'gemini'].includes(analysisDefaultProvider)) throw new Error('Invalid ANALYSIS_DEFAULT_PROVIDER');

export const env = Object.freeze({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: port('API_PORT', 4000),
  host,
  trustProxy: proxyAddresses(),
  analysisDefaultProvider,
  mongoUri: requiredUrl('MONGO_URI', 'mongodb://127.0.0.1:27017/clipforge', ['mongodb:', 'mongodb+srv:']),
  redisUrl: requiredUrl('REDIS_URL', 'redis://127.0.0.1:6379', ['redis:', 'rediss:']),
  aiEngineUrl: requiredUrl('AI_ENGINE_URL', 'http://127.0.0.1:8000', ['http:', 'https:']),
  frontendOrigin,
  jwtAccessSecret: secret('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: secret('JWT_REFRESH_SECRET'),
});
