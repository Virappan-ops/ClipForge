
import mongoose from 'mongoose';
import { createClient } from 'redis';
import { env } from '../config/env.js';

const redis = createClient({
  url: env.redisUrl,
  disableOfflineQueue: true,
  socket: {
    connectTimeout: 2000,
    reconnectStrategy: (retries) => Math.min(500 * 2 ** retries, 5000),
  },
});
let redisConnectPromise;
let reconnectAttempt = 0;

redis.on('error', (error) => {
  console.error('Redis connection error:', error.message);
});

redis.on('reconnecting', () => {
  reconnectAttempt += 1;
  console.log(`Redis reconnect attempt ${reconnectAttempt}`);
});

redis.on('ready', () => {
  reconnectAttempt = 0;
  console.log('Redis connection ready');
});

function connectRedis() {
  if (redis.isOpen) return Promise.resolve();
  if (!redisConnectPromise) {
    console.log('Redis connect attempt');
    redisConnectPromise = redis.connect()
      .catch((error) => console.error('Redis connect failed:', error.message))
      .finally(() => { redisConnectPromise = undefined; });
  }
  return redisConnectPromise;
}

export async function connectDependencies({ required = false, timeoutMs = 10000 } = {}) {
  const connecting = Promise.allSettled([
    mongoose.connect(env.mongoUri, {
      serverSelectionTimeoutMS: 2000,
    }),
    connectRedis(),
  ]);
  if (!required) { await connecting; return; }
  let timeout;
  try {
    await Promise.race([connecting, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error('Required MongoDB/Redis startup connectivity timed out')), timeoutMs);
    })]);
    if (await checkMongo() !== 'up' || await checkRedis() !== 'up') throw new Error('Required MongoDB/Redis startup connectivity unavailable');
  } finally { clearTimeout(timeout); }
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
  if (!redis.isOpen) void connectRedis();
  let timeout;
  try {
    const result = await Promise.race([
      redis.ping(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Redis PING timed out')), 2000);
      }),
    ]);
    return result === 'PONG' ? 'up' : 'down';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timeout);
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
    checkMongo(),
    checkRedis(),
    checkAiEngine(),
  ]);

  const services = {
    db,
    redis: redisStatus,
    'ai-engine': aiEngine,
  };

  return {
    status: Object.values(services).every(
      (status) => status === 'up',
    )
      ? 'up'
      : 'degraded',
    services,
  };
}

export async function closeDependencies() {
  await Promise.allSettled([
    mongoose.disconnect(),
    redis.isOpen ? redis.close() : Promise.resolve(),
  ]);
}
