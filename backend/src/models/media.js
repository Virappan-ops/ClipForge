import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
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
  stripPaths: [String],
  audioPath: String,
  ingest: Schema.Types.Mixed,
  meta: {
    duration: Number, fps: Number, width: Number, height: Number,
    vcodec: String, acodec: String, size: Number,
  },
  status: { type: String, default: 'uploaded' },
  permissionId: Schema.Types.ObjectId,
  analysisStatus: String,
  sourceAdmission: Schema.Types.Mixed,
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
permissionSchema.index({ userId: 1, videoId: 1 }, { unique: true });
export const PermissionRecord = mongoose.model('PermissionRecord', permissionSchema);

const videoDeletionJournalSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  operationId: { type: String, required: true, default: randomUUID },
  operationType: { type: String, required: true, enum: ['delete', 'upload_rollback'], default: 'delete' },
  videoSnapshot: { type: Schema.Types.Mixed, required: true },
  permissionSnapshots: { type: [Schema.Types.Mixed], required: true, default: [] },
  filePaths: { type: [String], required: true, default: [] },
  quarantineFiles: { type: [Schema.Types.Mixed], required: true, default: [] },
  stage: {
    type: String, required: true,
    enum: ['prepared', 'quarantined', 'permissions_deleted', 'video_deleted',
      'purging', 'files_deleted', 'upload_rollback', 'needs_review'],
    default: 'prepared',
  },
  attempts: { type: Number, required: true, default: 0, min: 0 },
  attemptToken: String,
  lastError: String,
  leaseToken: String,
  leaseUntil: Date,
});
videoDeletionJournalSchema.index({ userId: 1, videoId: 1 }, { unique: true });
videoDeletionJournalSchema.index({ userId: 1, stage: 1, updatedAt: 1 });
export const VideoDeletionJournal = mongoose.model('VideoDeletionJournal', videoDeletionJournalSchema);

const videoLeaseSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  kind: { type: String, required: true, enum: ['ingest', 'delete', 'analyze', 'render'] },
  token: { type: String, required: true },
  ownerId: { type: String, required: true },
  leaseUntil: { type: Date, required: true },
  heartbeatAt: { type: Date, required: true },
});
videoLeaseSchema.index({ userId: 1, videoId: 1 }, { unique: true });
export const VideoLease = mongoose.model('VideoLease', videoLeaseSchema);

const ingestOutboxSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  generationId: { type: String, required: true },
  steps: { type: Schema.Types.Mixed, required: true },
  lastError: String,
});
ingestOutboxSchema.index({ userId: 1, videoId: 1, generationId: 1 }, { unique: true });
export const IngestOutbox = mongoose.model('IngestOutbox', ingestOutboxSchema);

const transcriptSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  language: String,
  model: String,
  analysisRunId: Schema.Types.ObjectId,
  chunkIndex: Number,
  words: [{ w: String, s: Number, e: Number, c: Number }],
});
transcriptSchema.index({ userId: 1, videoId: 1, analysisRunId: 1, chunkIndex: 1 },
  { unique: true, partialFilterExpression: { chunkIndex: { $exists: true } } });
export const Transcript = mongoose.model('Transcript', transcriptSchema);

const signalSetSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  filePath: String,
  version: Number,
  analysisRunId: Schema.Types.ObjectId,
  // T11a stores the JSON artifact in MongoDB so deletion needs no extra filesystem paths.
  artifact: Schema.Types.Mixed,
});
signalSetSchema.index({ userId: 1, videoId: 1, analysisRunId: 1 },
  { unique: true, partialFilterExpression: { analysisRunId: { $exists: true } } });
export const SignalSet = mongoose.model('SignalSet', signalSetSchema);

const sceneSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  analysisRunId: Schema.Types.ObjectId,
  index: Number,
  start: Number,
  end: Number,
});
sceneSchema.index({ userId: 1, videoId: 1, analysisRunId: 1, index: 1 },
  { unique: true, partialFilterExpression: { analysisRunId: { $exists: true } } });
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
  candidateId: String,
  rerankStatus: String,
  confidenceLabel: String,
  suggestedTitle: String,
  suggestedDescription: String,
  suggestedHashtags: [String],
});
momentSchema.index({ userId: 1, videoId: 1, analysisRunId: 1, candidateId: 1 },
  { unique: true, partialFilterExpression: { candidateId: { $exists: true } } });
export const Moment = mongoose.model('Moment', momentSchema);

const analysisRunSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  mode: { type: String, enum: ['standard', 'enhanced'], default: 'standard' },
  params: Schema.Types.Mixed,
  vision: Schema.Types.Mixed,
  rerank: Schema.Types.Mixed,
  stages: [{ name: String, status: String, startedAt: Date, endedAt: Date, error: String, artifactJobId: String }],
  weightsProfile: String,
  // The run is also the durable analysis outbox. A new delivery number arms a retry.
  status: String,
  delivery: Number,
  engineJobId: String,
  engineStage: String,
  engineCompleted: Boolean,
  submitting: Boolean,
});
analysisRunSchema.index({ userId: 1, videoId: 1, createdAt: -1 });
export const AnalysisRun = mongoose.model('AnalysisRun', analysisRunSchema);
