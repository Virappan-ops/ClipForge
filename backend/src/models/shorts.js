import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';
import { validateEdl } from '../modules/shorts/edl.js';
import { HttpError } from '../utils/httpError.js';

const { Schema } = mongoose;
const shortSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  momentId: { type: Schema.Types.ObjectId, ref: 'Moment' },
  editId: { type: Schema.Types.ObjectId, ref: 'Edit' },
  editSave: Schema.Types.Mixed,
  deletion: Schema.Types.Mixed,
  publishingClaims: { type: [String], default: undefined },
  editRevision: Number,
  exportStartToken: String,
  renderRevision: Number,
  renderKind: { type: String, enum: ['short', 'brand', 'manual'], default: 'short' },
  brandKitId: Schema.Types.ObjectId,
  brandSnapshot: Schema.Types.Mixed,
  renderWatermark: { type: new Schema({ kitId: Schema.Types.ObjectId, png: Buffer,
    pos: String, opacity: Number, scale: Number }, { _id: false }), select: false },
  renderPercent: Number,
  title: String,
  description: String,
  metadataProvenance: Schema.Types.Mixed,
  hashtags: [String],
  status: String,
  sourceStart: Number,
  sourceEnd: Number,
  delivery: Number,
  attempt: Number,
  attemptToken: String,
  renderLeaseToken: String,
  renderLeaseBindingVersion: Number,
  renderLeaseBindings: { type: [new Schema({ videoId: { ...objectId, ref: 'Video' }, token: String }, { _id: false })], default: undefined },
  admissionLeaseToken: String,
  renderVideoIds: [{ type: Schema.Types.ObjectId, ref: 'Video' }],
  cancelRequestedDelivery: Number,
  cancelRequestedAt: Date,
  lastRenderOutcome: String,
  retiredTokens: [String],
  renderError: String,
  renderPath: String,
  thumbPath: String,
  duration: Number,
  layout: String,
  captionPresetId: Schema.Types.ObjectId,
  variantOf: Schema.Types.ObjectId,
  analysisRunId: { type: Schema.Types.ObjectId, ref: 'AnalysisRun' },
  generationBatchId: { type: Schema.Types.ObjectId, ref: 'GenerationBatch' },
  generationExecutorToken: String,
  captionStatus: { type: String, enum: ['available', 'unavailable', 'disabled'] },
  perceptualHash: String,
  sourceCreator: String,
  sourceUrl: String,
});
shortSchema.index({ userId: 1, momentId: 1 }, { unique: true, partialFilterExpression: { delivery: { $exists: true }, momentId: { $type: 'objectId' } } });
shortSchema.index({ userId: 1, renderKind: 1, createdAt: -1 });
shortSchema.index({ userId: 1, generationBatchId: 1, createdAt: -1 });
export const Short = mongoose.model('Short', shortSchema);

const SHORT_MOMENT_INDEX_NAME = 'userId_1_momentId_1';
const SHORT_MOMENT_GUARD_NAME = 'userId_1_momentId_1_v2_guard';
const SHORT_MOMENT_KEY = { userId: 1, momentId: 1 };
const SHORT_MOMENT_GUARD_KEY = { momentId: 1, userId: 1 };
const SHORT_MOMENT_OPTIONS = {
  unique: true,
  partialFilterExpression: { delivery: { $exists: true }, momentId: { $type: 'objectId' } },
};
const MIGRATION_LEASE_MS = 30_000;

let activeMigrationPromise = null;

export async function waitShortMigrationGate() {
  while (activeMigrationPromise) {
    await activeMigrationPromise;
  }
}

function keysMatch(actual, expected) {
  if (!actual || typeof actual !== 'object') return false;
  const aEntries = Object.entries(actual);
  const eEntries = Object.entries(expected);
  return aEntries.length === eEntries.length
    && aEntries.every(([k, v], i) => k === eEntries[i][0] && v === eEntries[i][1]);
}

function sameMomentPartialFilter(expr) {
  return Boolean(
    expr && typeof expr === 'object'
    && Object.keys(expr).length === 2
    && expr.delivery && typeof expr.delivery === 'object'
    && Object.keys(expr.delivery).length === 1 && expr.delivery.$exists === true
    && expr.momentId && typeof expr.momentId === 'object'
    && Object.keys(expr.momentId).length === 1 && expr.momentId.$type === 'objectId',
  );
}

function isTargetShortMomentIndex(index) {
  return Boolean(
    index
    && index.name === SHORT_MOMENT_INDEX_NAME
    && index.unique === true
    && keysMatch(index.key, SHORT_MOMENT_KEY)
    && sameMomentPartialFilter(index.partialFilterExpression),
  );
}

function isValidShadowGuardIndex(index) {
  return Boolean(
    index
    && index.name === SHORT_MOMENT_GUARD_NAME
    && index.unique === true
    && keysMatch(index.key, SHORT_MOMENT_GUARD_KEY)
    && sameMomentPartialFilter(index.partialFilterExpression),
  );
}

function migrationLockId(collection) {
  return `short_moment_index:${collection.namespace}`;
}

function migrationLocksCollection(collection, migrationsCollection) {
  if (migrationsCollection) return migrationsCollection;
  const db = collection?.conn?.db
    ?? (collection?.client && collection?.dbName ? collection.client.db(collection.dbName) : mongoose.connection.db);
  if (!db) throw new Error('MongoDB database handle unavailable for migration lock check');
  return db.collection('migrations');
}

/**
 * Verifies the database Short index and migration-lock state directly before admitting writes or renders.
 * Fails closed (throws) when legacy/corrupted index definitions or active/stale migration locks exist.
 */
export async function assertShortIndexReady({
  collection = Short.collection,
  migrationsCollection,
} = {}) {
  await waitShortMigrationGate();
  const locks = migrationLocksCollection(collection, migrationsCollection);
  const lock = await locks.findOne({ _id: migrationLockId(collection) });
  if (lock) {
    throw new HttpError(503, 'INDEX_MIGRATION_REQUIRED', 'Short collection index migration lock is present');
  }
  let indexes;
  try {
    indexes = await collection.indexes();
  } catch (error) {
    if (error?.code === 26 || /NamespaceNotFound/i.test(error?.message || '')) {
      throw new HttpError(503, 'INDEX_MIGRATION_REQUIRED', 'Short collection index has not been initialized', { cause: error });
    }
    throw error;
  }
  const existing = indexes.find(idx => idx.name === SHORT_MOMENT_INDEX_NAME);
  const guard = indexes.find(idx => idx.name === SHORT_MOMENT_GUARD_NAME);
  if (!isTargetShortMomentIndex(existing) || guard) {
    throw new HttpError(503, 'INDEX_MIGRATION_REQUIRED', 'Short collection index requires migration');
  }
}

/**
 * Controlled, idempotent migration replacing legacy `{ userId, momentId }` partial unique index
 * without `syncIndexes()`, dropping unrelated indexes, deleting records, or stealing active locks.
 */
export async function migrateShortMomentIndex({
  collection = Short.collection,
  migrationsCollection,
  ownerId = `${process.pid}-${randomUUID()}`,
  leaseMs = MIGRATION_LEASE_MS,
  stepHook,
} = {}) {
  const lockId = migrationLockId(collection);
  const locks = migrationLocksCollection(collection, migrationsCollection);
  const token = randomUUID();
  const now = new Date();
  try {
    await locks.insertOne({
      _id: lockId,
      ownerId,
      token,
      pid: process.pid,
      heartbeatAt: now,
      leaseUntil: new Date(now.getTime() + leaseMs),
    });
  } catch (error) {
    if (error?.code === 11000) {
      const held = await locks.findOne({ _id: lockId });
      if (held && held.leaseUntil <= new Date()) {
        throw new Error(`Short moment index migration lock requires offline recovery (token=${held.token})`, { cause: error });
      }
      throw new Error('Short moment index migration is already in progress', { cause: error });
    }
    throw error;
  }

  let releaseGate;
  const previousGate = activeMigrationPromise;
  const gatePromise = new Promise(resolve => { releaseGate = resolve; });
  activeMigrationPromise = previousGate ? previousGate.then(() => gatePromise) : gatePromise;

  const renewAndVerifyLock = async () => {
    const checkNow = new Date();
    const res = await locks.updateOne(
      { _id: lockId, ownerId, token, leaseUntil: { $gt: checkNow } },
      { $set: { heartbeatAt: checkNow, leaseUntil: new Date(checkNow.getTime() + leaseMs) } },
    );
    if (res.matchedCount !== 1) {
      throw new Error('Short moment index migration lost lock ownership');
    }
  };

  try {
    let indexes;
    try {
      indexes = await collection.indexes();
    } catch (error) {
      if (error?.code === 26 || /NamespaceNotFound/i.test(error?.message || '')) {
        await renewAndVerifyLock();
        await collection.createIndex(SHORT_MOMENT_KEY, { ...SHORT_MOMENT_OPTIONS, name: SHORT_MOMENT_INDEX_NAME });
        const verified = await collection.indexes();
        const created = verified.find(idx => idx.name === SHORT_MOMENT_INDEX_NAME);
        if (!isTargetShortMomentIndex(created)) {
          throw new Error('Short moment index creation verification failed', { cause: error });
        }
        return { status: 'created' };
      }
      throw error;
    }

    const existing = indexes.find(idx => idx.name === SHORT_MOMENT_INDEX_NAME);
    let guard = indexes.find(idx => idx.name === SHORT_MOMENT_GUARD_NAME);

    if (isTargetShortMomentIndex(existing)) {
      if (guard) {
        await renewAndVerifyLock();
        await collection.dropIndex(SHORT_MOMENT_GUARD_NAME).catch(e => { if (e?.code !== 27) throw e; });
      }
      return { status: 'unchanged' };
    }

    if (guard && !isValidShadowGuardIndex(guard)) {
      await renewAndVerifyLock();
      await collection.dropIndex(SHORT_MOMENT_GUARD_NAME);
      guard = null;
    }

    await stepHook?.('before_guard');

    if (!guard) {
      await renewAndVerifyLock();
      await collection.createIndex(SHORT_MOMENT_GUARD_KEY, { ...SHORT_MOMENT_OPTIONS, name: SHORT_MOMENT_GUARD_NAME });
      const postGuard = await collection.indexes();
      guard = postGuard.find(idx => idx.name === SHORT_MOMENT_GUARD_NAME);
      if (!isValidShadowGuardIndex(guard)) {
        throw new Error('Shadow guard index verification failed');
      }
    }

    await stepHook?.('after_guard');

    if (existing) {
      // Never drop legacy index unless replacement uniqueness guard has been positively verified above.
      await renewAndVerifyLock();
      await collection.dropIndex(SHORT_MOMENT_INDEX_NAME);
    }

    await stepHook?.('after_drop_legacy');

    await renewAndVerifyLock();
    await collection.createIndex(SHORT_MOMENT_KEY, { ...SHORT_MOMENT_OPTIONS, name: SHORT_MOMENT_INDEX_NAME });

    const updated = await collection.indexes();
    const target = updated.find(idx => idx.name === SHORT_MOMENT_INDEX_NAME);
    if (!isTargetShortMomentIndex(target)) {
      throw new Error('Short moment index verification failed after migration');
    }

    await stepHook?.('after_create_target');

    if (updated.some(idx => idx.name === SHORT_MOMENT_GUARD_NAME)) {
      await renewAndVerifyLock();
      await collection.dropIndex(SHORT_MOMENT_GUARD_NAME).catch(e => { if (e?.code !== 27) throw e; });
    }

    return { status: 'migrated' };
  } finally {
    if (activeMigrationPromise === gatePromise) activeMigrationPromise = null;
    releaseGate();
    await locks.deleteOne({ _id: lockId, ownerId, token }).catch(() => {});
  }
}

/**
 * Explicit guarded offline recovery for an expired migration lock after verifying the previous
 * executor stopped and matching the exact observed lock token.
 */
export async function recoverStaleShortMigrationLock({
  collection = Short.collection,
  migrationsCollection,
  expectedToken,
  confirmExecutorsStopped = false,
} = {}) {
  if (confirmExecutorsStopped !== true) {
    throw new Error('Offline migration lock recovery requires confirming prior executors stopped');
  }
  if (typeof expectedToken !== 'string' || !expectedToken) {
    throw new Error('Offline migration lock recovery requires expectedToken');
  }
  const lockId = migrationLockId(collection);
  const locks = migrationLocksCollection(collection, migrationsCollection);
  const now = new Date();
  const cleared = await locks.findOneAndDelete({
    _id: lockId,
    token: expectedToken,
    leaseUntil: { $lte: now },
  });
  if (!cleared) {
    throw new Error('No matching expired migration lock found for recovery');
  }
  return migrateShortMomentIndex({ collection, migrationsCollection });
}

const editSchema = ownedSchema({
  shortId: { ...objectId, ref: 'Short' },
  version: { type: Number, required: true, default: 1 },
  lastSaveToken: String,
  edl: { type: Schema.Types.Mixed, required: true, validate: value => Boolean(validateEdl(value)) },
  assets: [Schema.Types.Mixed],
});
editSchema.index({ userId: 1, shortId: 1, version: 1 }, { unique: true });
export const Edit = mongoose.model('Edit', editSchema);

const assetSchema = ownedSchema({
  kind: { type: String, enum: ['video', 'audio', 'image', 'font', 'sfx'], required: true },
  path: { type: String, required: true },
  audioPath: String,
  title: String,
  originalName: String,
  status: { type: String, enum: ['ready', 'deleting'], default: 'ready' },
  hiddenFromLibrary: { type: Boolean, default: false },
  meta: Schema.Types.Mixed,
  licenseNote: String,
});
assetSchema.index({ userId: 1, kind: 1, createdAt: -1 });
export const Asset = mongoose.model('Asset', assetSchema);

const generationBatchItemSchema = new Schema({
  momentId: { ...objectId, ref: 'Moment' },
  shortId: { type: Schema.Types.ObjectId, ref: 'Short', default: null },
  editId: { type: Schema.Types.ObjectId, ref: 'Edit', default: null },
  state: { type: String, enum: ['pending', 'accepted', 'reused', 'skipped', 'failed'], default: 'pending' },
  status: { type: String, default: null },
  title: { type: String, default: null },
  duration: { type: Number, default: null },
  captionNote: { type: String, default: null },
  error: { type: String, default: null },
  code: { type: String, default: null },
}, { _id: false });

const generationBatchSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  analysisRunId: { ...objectId, ref: 'AnalysisRun' },
  idempotencyKey: { type: String, required: true },
  status: { type: String, enum: ['running', 'completed', 'partial', 'failed'], default: 'running' },
  preferences: Schema.Types.Mixed,
  executorToken: String,
  executorAccountToken: String,
  recovery: Schema.Types.Mixed,
  items: { type: [generationBatchItemSchema], default: [] },
  captionNote: { type: String, default: null },
  error: { type: String, default: null },
});
generationBatchSchema.index({ userId: 1, analysisRunId: 1, idempotencyKey: 1 }, { unique: true });
generationBatchSchema.index({ userId: 1, createdAt: -1 });
export const GenerationBatch = mongoose.model('GenerationBatch', generationBatchSchema);
