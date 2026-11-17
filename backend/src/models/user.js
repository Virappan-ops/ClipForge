import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true, unique: true },
  passwordHash: { type: String, required: true, select: false },
  name: { type: String, required: true, trim: true },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  settings: {
    llmProvider: String,
    whisperModel: String,
    defaultBrandKitId: mongoose.Schema.Types.ObjectId,
  },
}, { timestamps: true });

export const User = mongoose.model('User', schema);
