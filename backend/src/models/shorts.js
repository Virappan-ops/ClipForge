import mongoose from 'mongoose';
import { ownedSchema, objectId } from './ownedSchema.js';

const { Schema } = mongoose;
const shortSchema = ownedSchema({
  videoId: { ...objectId, ref: 'Video' },
  momentId: { type: Schema.Types.ObjectId, ref: 'Moment' },
  editId: { type: Schema.Types.ObjectId, ref: 'Edit' },
  title: String,
  description: String,
  hashtags: [String],
  status: String,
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
export const Short = mongoose.model('Short', shortSchema);

const editSchema = ownedSchema({
  shortId: { ...objectId, ref: 'Short' },
  version: { type: Number, required: true, default: 1 },
  edl: Schema.Types.Mixed,
  assets: [Schema.Types.Mixed],
});
export const Edit = mongoose.model('Edit', editSchema);

const assetSchema = ownedSchema({
  kind: { type: String, enum: ['video', 'audio', 'image', 'font', 'sfx'], required: true },
  path: { type: String, required: true },
  meta: Schema.Types.Mixed,
  licenseNote: String,
});
export const Asset = mongoose.model('Asset', assetSchema);
