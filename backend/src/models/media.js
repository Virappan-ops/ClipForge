import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';

const { Schema } = mongoose;
const videoSchema = ownedSchema({
  title: { type: String, required: true },
  sourceType: { type: String, enum: ['upload', 'url'], required: true },
  sourceUrl: String,
  creatorName: String,
  game: { type: String, default: 'gta6' },
  filePath: String,
  proxyPath: String,
  thumbPath: String,
  meta: {
    duration: Number, fps: Number, width: Number, height: Number,
    vcodec: String, acodec: String, size: Number,
  },
  status: String,
  permissionId: Schema.Types.ObjectId,
  analysisStatus: String,
  error: String,
});
export const Video = mongoose.model('Video', videoSchema);

const permissionSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  type: { type: String, required: true },
  creatorName: String,
  sourceUrl: String,
  evidenceNote: String,
  evidenceFilePath: String,
  attestedAt: Date,
  attestedBy: { type: Schema.Types.ObjectId, ref: 'User' },
});
export const PermissionRecord = mongoose.model('PermissionRecord', permissionSchema);

const transcriptSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  language: String,
  model: String,
  words: [{ w: String, s: Number, e: Number, c: Number }],
});
export const Transcript = mongoose.model('Transcript', transcriptSchema);

const signalSetSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  filePath: String,
  version: Number,
});
export const SignalSet = mongoose.model('SignalSet', signalSetSchema);

const sceneSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  index: Number,
  start: Number,
  end: Number,
});
export const Scene = mongoose.model('Scene', sceneSchema);

const momentSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  start: Number,
  end: Number,
  category: String,
  confidence: Number,
  score: Number,
  subScores: { hook: Number, flow: Number, payoff: Number, fit: Number },
  signals: { audio: Number, motion: Number, transcript: Number, vision: Number, chat: Number },
  reasons: [String],
  origin: { type: String, enum: ['ai', 'user'], default: 'ai' },
  state: { type: String, enum: ['suggested', 'confirmed', 'rejected'], default: 'suggested' },
  analysisRunId: Schema.Types.ObjectId,
});
export const Moment = mongoose.model('Moment', momentSchema);

const analysisRunSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  params: Schema.Types.Mixed,
  stages: [{ name: String, status: String, startedAt: Date, endedAt: Date, error: String }],
  weightsProfile: String,
});
export const AnalysisRun = mongoose.model('AnalysisRun', analysisRunSchema);
