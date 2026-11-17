import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';

const { Schema } = mongoose;
const socialAccountSchema = ownedSchema({
  platform: { type: String, required: true },
  externalId: String,
  displayName: String,
  scopes: [String],
  accessTokenEnc: String,
  refreshTokenEnc: String,
  expiresAt: Date,
  status: String,
});
export const SocialAccount = mongoose.model('SocialAccount', socialAccountSchema);

const postSchema = ownedSchema({
  shortId: { ...objectId, ref: 'Short' },
  socialAccountId: { type: Schema.Types.ObjectId, ref: 'SocialAccount' },
  platform: String,
  title: String,
  description: String,
  hashtags: [String],
  visibility: String,
  scheduledAt: Date,
  status: { type: String, enum: ['draft', 'scheduled', 'publishing', 'published', 'failed'], default: 'draft' },
  remoteId: String,
  remoteUrl: String,
  error: String,
  attempts: { type: Number, default: 0 },
});
export const Post = mongoose.model('Post', postSchema);

const metricSchema = ownedSchema({
  postId: { ...objectId, ref: 'Post' },
  source: { type: String, enum: ['actual', 'estimated'], required: true },
  pulledAt: Date,
  views: Number,
  avgViewDuration: Number,
  avgViewPct: Number,
  viewedVsSwiped: Number,
  subsGained: Number,
  likes: Number,
  comments: Number,
});
export const Metric = mongoose.model('Metric', metricSchema);
