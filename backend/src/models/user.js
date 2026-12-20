import mongoose from 'mongoose';

const schema = new mongoose.Schema({
  email: { type: String, required: true, lowercase: true, trim: true, unique: true },
  deletionState: {type:String,enum:['deleting'],select:false},
  deletionManifest: {type:mongoose.Schema.Types.Mixed,select:false},
  deletionLock: {type:new mongoose.Schema({token:String,startedAt:Date,heartbeatAt:Date},{_id:false}),default:undefined,select:false},
  accountOperations: {type:[new mongoose.Schema({token:String,kind:String,file:String,audioAssetId:String,derivedFile:String,fileRoot:String,startedAt:Date},{_id:false})],default:undefined,select:false},
  sessionVersion: { type: Number, default: 0 },
  resetGrant: { type: String, select: false },
  resetExpiresAt: { type: Date, select: false },
  avatarUrl: String,
  customAvatar: String,
  emailVerifiedAt: Date,
  lastInteractiveLoginAt: Date,
  enhancedBudget: { type:new mongoose.Schema({day:String,used:Number},{_id:false}),default:undefined,select:false },
  googleSubject: { type: String, unique: true, sparse: true, select: false },
  passwordHash: { type: String, required: function () { return !this.googleSubject; }, select: false },
  name: { type: String, required: true, trim: true },
  role: { type: String, enum: ['user', 'admin'], default: 'user' },
  settings: {
    llmProvider: String,
    whisperModel: String,
    defaultBrandKitId: mongoose.Schema.Types.ObjectId,
  },
}, { timestamps: true });

export const User = mongoose.model('User', schema);
