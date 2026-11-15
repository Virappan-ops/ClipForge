import mongoose from 'mongoose';
import { createClient } from 'redis';
import { env } from '../config/env.js';

const redis = createClient({
  url: env.redisUrl,
  socket: { connectTimeout: 2000, reconnectStrategy: false },
});
redis.on('error', (error) => console.error('Redis connection error:', error.message));

export async function connectDependencies() {
  await Promise.allSettled([
    mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 2000 }),
    redis.connect(),
  ]);
}

async function checkMongo() {
  if (mongoose.connection.readyState !== 1) return 'down';
  try {
    await mongoose.connection.db.admin().ping();
    return 'up';
  } catch {
    return 'down';
  }
}

async function checkRedis() {
  if (!redis.isReady) return 'down';
  try {
    return (await redis.ping()) === 'PONG' ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

async function checkAiEngine() {
  try {
    const response = await fetch(new URL('/health', env.aiEngineUrl), {
      signal: AbortSignal.timeout(2000),
    });
    const body = await response.json();
    return response.ok && body.status === 'up' ? 'up' : 'down';
  } catch {
    return 'down';
  }
}

export async function getHealth() {
  const [db, redisStatus, aiEngine] = await Promise.all([
    checkMongo(), checkRedis(), checkAiEngine(),
  ]);
  const services = { db, redis: redisStatus, 'ai-engine': aiEngine };
  return {
    status: Object.values(services).every((status) => status === 'up') ? 'up' : 'degraded',
    services,
  };
}

export async function closeDependencies() {
  await Promise.allSettled([
    mongoose.disconnect(),
    redis.isOpen ? redis.close() : Promise.resolve(),
  ]);
}
