import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';

config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)), quiet: true });

function requiredUrl(name, fallback, protocols) {
  const value = process.env[name] || fallback;
  const url = new URL(value);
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

export const env = Object.freeze({
  nodeEnv: process.env.NODE_ENV || 'development',
  port: port('API_PORT', 4000),
  mongoUri: requiredUrl('MONGO_URI', 'mongodb://127.0.0.1:27017/clipforge', ['mongodb:', 'mongodb+srv:']),
  redisUrl: requiredUrl('REDIS_URL', 'redis://127.0.0.1:6379', ['redis:', 'rediss:']),
  aiEngineUrl: requiredUrl('AI_ENGINE_URL', 'http://127.0.0.1:8000', ['http:', 'https:']),
  frontendOrigin: requiredUrl('FRONTEND_ORIGIN', 'http://127.0.0.1:5173', ['http:', 'https:']),
  jwtAccessSecret: secret('JWT_ACCESS_SECRET'),
  jwtRefreshSecret: secret('JWT_REFRESH_SECRET'),
});
