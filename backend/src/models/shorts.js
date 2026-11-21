import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';
import { validateEdl } from '../modules/shorts/edl.js';

const { Schema } = mongoose;
const shortSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  momentId: { type: Schema.Types.ObjectId, ref: 'Moment' },
  editId: { type: Schema.Types.ObjectId, ref: 'Edit' },
  editSave: Schema.Types.Mixed,
  editRevision: Number,
  exportStartToken: String,
  renderRevision: Number,
  renderWatermark: { type: new Schema({ kitId: Schema.Types.ObjectId, png: Buffer,
    pos: String, opacity: Number, scale: Number }, { _id: false }), select: false },
  renderPercent: Number,
  title: String,
  description: String,
  hashtags: [String],
  status: String,
  sourceStart: Number,
  sourceEnd: Number,
  delivery: Number,
  attempt: Number,
  attemptToken: String,
  retiredTokens: [String],
  renderError: String,
  renderPath: String,
  thumbPath: String,
  duration: Number,
  layout: String,
  captionPresetId: Schema.Types.ObjectId,
  variantOf: Schema.Types.ObjectId,
  perceptualHash: String,
  sourceCreator: String,
  sourceUrl: String,
});
shortSchema.index({ userId: 1, momentId: 1 }, { unique: true, partialFilterExpression: { delivery: { $exists: true } } });
export const Short = mongoose.model('Short', shortSchema);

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
  meta: Schema.Types.Mixed,
  licenseNote: String,
});
export const Asset = mongoose.model('Asset', assetSchema);
