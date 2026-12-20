import mongoose from 'mongoose';
import { ownedSchema } from './ownedSchema.js';

import { templateInput } from './brandTemplate.js';

const { Schema } = mongoose;
const brandKitSchema = ownedSchema({
  name: { type: String, required: true },
  colors: [String],
  fonts: [String],
  template: { type: Schema.Types.Mixed, validate: value => templateInput.safeParse(value).success },
  logoPath: String,
  hasLogo: { type: Boolean, default: false },
  logoPng: { type: Buffer, select: false },
  watermark: { pos: String, opacity: Number, scale: Number },
  introPath: String,
  outroPath: String,
});
export const BrandKit = mongoose.model('BrandKit', brandKitSchema);

const captionPresetSchema = ownedSchema({
  name: { type: String, required: true },
  style: {
    font: String, size: Number, color: String, outline: String,
    highlightColor: String, position: String, animation: String,
  },
});
export const CaptionPreset = mongoose.model('CaptionPreset', captionPresetSchema);

const thumbnailTemplateSchema = new Schema({
  userId: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    required: function () {
      return !this.system;
    },
  },
  system: {
    type: Boolean,
    default: false,
    immutable: true,
  },
  name: { type: String, required: true },
  layers: [Schema.Types.Mixed],
}, { timestamps: true });

thumbnailTemplateSchema.index({ userId: 1, createdAt: -1 });
thumbnailTemplateSchema.index({ system: 1, createdAt: -1 });

export const ThumbnailTemplate = mongoose.model(
  'ThumbnailTemplate',
  thumbnailTemplateSchema,
);
