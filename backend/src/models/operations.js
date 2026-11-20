import mongoose from 'mongoose';
import { ownedSchema } from './ownedSchema.js';

const { Schema } = mongoose;
const jobSchema = ownedSchema({
  queue: String,
  type: String,
  refType: String,
  refId: Schema.Types.ObjectId,
  videoId: Schema.Types.ObjectId,
  outboxId: Schema.Types.ObjectId,
  state: String,
  progress: Number,
  error: String,
  attempts: Number,
  startedAt: Date,
  endedAt: Date,
});
jobSchema.index({ userId: 1, queue: 1, outboxId: 1, type: 1 },
  { unique: true, partialFilterExpression: { outboxId: { $exists: true } } });
jobSchema.index({ userId: 1, updatedAt: -1 });
jobSchema.index({ userId: 1, videoId: 1, queue: 1 });
export const Job = mongoose.model('Job', jobSchema);

const auditLogSchema = ownedSchema({
  action: { type: String, required: true },
  entity: String,
  entityId: Schema.Types.ObjectId,
  meta: Schema.Types.Mixed,
  at: { type: Date, default: Date.now },
});
export const AuditLog = mongoose.model('AuditLog', auditLogSchema);
