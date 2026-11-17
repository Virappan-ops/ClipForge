import mongoose from 'mongoose';
import { ownedSchema } from './ownedSchema.js';

const { Schema } = mongoose;
const jobSchema = ownedSchema({
  queue: String,
  type: String,
  refType: String,
  refId: Schema.Types.ObjectId,
  state: String,
  progress: Number,
  error: String,
  attempts: Number,
  startedAt: Date,
  endedAt: Date,
});
export const Job = mongoose.model('Job', jobSchema);

const auditLogSchema = ownedSchema({
  action: { type: String, required: true },
  entity: String,
  entityId: Schema.Types.ObjectId,
  meta: Schema.Types.Mixed,
  at: { type: Date, default: Date.now },
});
export const AuditLog = mongoose.model('AuditLog', auditLogSchema);
