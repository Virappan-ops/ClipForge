import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';

const schema = ownedSchema({
  userId: { ...objectId, ref: 'User' },
  tokenHash: { type: String, required: true, unique: true },
  expiresAt: { type: Date, required: true },
  revokedAt: Date,
});
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const RefreshSession = mongoose.model('RefreshSession', schema);
