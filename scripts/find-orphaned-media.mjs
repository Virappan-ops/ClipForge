import mongoose from 'mongoose';
import { env } from '../backend/src/config/env.js';
import { discoverUnjournaledUploads } from '../backend/src/modules/videos/videos.orphans.js';

await mongoose.connect(env.mongoUri, { serverSelectionTimeoutMS: 5000 });
try {
  const candidates = await discoverUnjournaledUploads();
  process.stdout.write(`${JSON.stringify({ candidates }, null, 2)}\n`);
} finally {
  await mongoose.disconnect();
}
