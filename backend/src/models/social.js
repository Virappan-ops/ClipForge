import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';

const { Schema } = mongoose;
const socialAccountSchema = ownedSchema({
  platform: { type: String, required: true },
  externalId: String,
  displayName: String,
  scopes: [String],
  accessTokenEnc: { type:String, select:false },
  refreshTokenEnc: { type:String, select:false },
  credentialVersion: Number,
  expiresAt: Date,
  status: String,
  analyticsEnabled: Boolean,
  analyticsGeneration: Number,
  analyticsCheckedAt: Date,
  analyticsCheckAfter: Date,
  analyticsPullAfter: Date,
  analyticsPurgePending: Boolean,
});
socialAccountSchema.index({userId:1,platform:1,externalId:1},
  {unique:true,partialFilterExpression:{externalId:{$type:'string'}}});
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
  uploadAt: Date,
  publishedAt: Date,
  analytics: Schema.Types.Mixed,
  visibilityDelivery: Number,
  status: { type: String, enum: ['draft','queued','uploading','private_review','scheduled','publishing',
    'published','failed','needs_review','cancelled'], default:'draft' },
  channelId: String,
  idempotencyKey: String,
  delivery: Number,
  renderIdentity: Schema.Types.Mixed,
  checklist: Schema.Types.Mixed,
  attribution: String,
  madeForKids: Boolean,
  synthetic: Boolean,
  paidPromotion: Boolean,
  action: String,
  claim: String,
  claimUntil: Date,
  nextAttemptAt: Date,
  sessionEnc: { type:String, select:false },
  sessionStarting: Boolean,
  uploadRetry: { type:String, enum:['restart','resume'] },
  offset: Number,
  remoteId: String,
  remoteUrl: String,
  error: String,
  attempts: { type: Number, default: 0 },
});
postSchema.index({userId:1,idempotencyKey:1},{unique:true,partialFilterExpression:{idempotencyKey:{$type:'string'}}});
postSchema.index({userId:1,status:1,nextAttemptAt:1});
export const Post = mongoose.model('Post', postSchema);

const metricSchema = ownedSchema({
  postId: { ...objectId, ref: 'Post' },
  source: { type: String, enum: ['actual', 'estimated'], required: true },
  pulledAt: Date,
  accountId: Schema.Types.ObjectId,
  channelId: String,
  remoteId: String,
  generation: Number,
  pullKey: String,
  expiresAt: Date,
  startDate: String,
  endDate: String,
  availableThrough: String,
  availability: { type:String, enum:['pending','available','unavailable'] },
  views: Number,
  avgViewDuration: Number,
  avgViewPct: Number,
  viewedVsSwiped: Number,
  subsGained: Number,
  likes: Number,
  comments: Number,
});
metricSchema.index({userId:1,accountId:1,generation:1,pullKey:1},
  {unique:true,partialFilterExpression:{pullKey:{$type:'string'}}});
metricSchema.index({expiresAt:1},{expireAfterSeconds:0});
export const Metric = mongoose.model('Metric', metricSchema);
