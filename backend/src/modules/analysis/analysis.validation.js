import { z } from 'zod';
import { HttpError } from '../../utils/httpError.js';

export const analysisModes = ['standard', 'enhanced'];
export const durationPresets = ['15-30', '30-60', '60-90', 'custom'];
export const contentProfiles = ['gaming', 'podcast', 'general'];
export const MAX_BATCH_GENERATE_MOMENTS = 12;
export const standardStages = ['transcribe', 'scenes', 'signals', 'score'];
export const enhancedStages = ['transcribe', 'scenes', 'signals', 'vision', 'score'];
export const stages = [...enhancedStages];
export const eventIds = [
  'police_chase', 'police_escape', 'car_crash', 'shootout', 'explosion', 'stunt_drift',
  'supercar_showcase', 'funny_npc', 'unexpected_incident', 'story_dialogue', 'emotional_scene',
  'cinematic_environment', 'streamer_reaction', 'discovery_easter_egg', 'none',
];
export const unavailable = {
  vision: 'Live vision is disabled in Standard Analysis mode',
  rerank: 'Live reranking is disabled in Standard Analysis mode',
};
export const prerequisites = {
  transcribe: [], scenes: [], signals: ['transcribe'], vision: ['signals'], score: ['transcribe', 'scenes', 'signals'],
};

const id = z.string().regex(/^[a-f\d]{24}$/i);
export const generationPreferencesSchema = z.object({
  targetCount: z.number().int().min(1).max(MAX_BATCH_GENERATE_MOMENTS).nullable().default(null),
  durationPreset: z.enum(durationPresets).default('30-60'),
  minDuration: z.number().min(15).max(59).optional(),
  maxDuration: z.number().min(15).max(90).optional(),
  contentProfile: z.enum(contentProfiles).default('gaming'),
  layout: z.enum(['gameplay_full', 'blur_fill']).default('gameplay_full'),
  autoCaptions: z.boolean().default(true),
  captionPresetId: z.enum(['classic-v1', 'bold-v1']).default('classic-v1'),
  brandKitId: id.nullable().default(null),
  applyBrandTemplate: z.boolean().default(false),
  applyWatermark: z.boolean().default(true),
}).strict().superRefine((val, ctx) => {
  if (val.minDuration !== undefined && val.maxDuration !== undefined && val.minDuration > val.maxDuration) {
    ctx.addIssue({ code: 'custom', message: 'Minimum duration cannot exceed maximum duration' });
  }
});

export function resolveGenerationDurationRange(prefs = {}) {
  const preset = prefs?.durationPreset || '30-60';
  let minDuration;
  let maxDuration;
  let requestedMax;
  if (preset === '15-30') {
    minDuration = 15;
    maxDuration = 30;
    requestedMax = 30;
  } else if (preset === '30-60') {
    minDuration = 25;
    maxDuration = 59;
    requestedMax = 60;
  } else if (preset === '60-90') {
    minDuration = 45;
    maxDuration = 59;
    requestedMax = 90;
  } else {
    minDuration = Number.isFinite(prefs?.minDuration) ? Math.max(15, Math.min(59, prefs.minDuration)) : 15;
    requestedMax = Number.isFinite(prefs?.maxDuration) ? Math.max(minDuration, Math.min(90, prefs.maxDuration)) : 59;
    maxDuration = Math.min(59, requestedMax);
  }
  const platformCapped = requestedMax > 59;
  return {
    preset,
    minDuration,
    maxDuration,
    requestedMax,
    platformCapped,
    note: platformCapped
      ? 'YouTube Shorts enforces a 59s maximum output duration; generated highlights are bounded to 15–59s.'
      : null,
  };
}

export const analyzeInput = z.union([
  z.object({ retryRunId: id }).strict(),
  z.object({
    provider: z.enum(['gemini', 'ollama']).optional(),
    mode: z.enum(analysisModes).default('standard'),
    stages: z.array(z.enum(stages)).min(1).max(5).refine((items) => new Set(items).size === items.length).optional(),
    weightsProfile: z.enum(['edited_youtube', 'gaming', 'podcast', 'general']).default('edited_youtube'),
    preferences: generationPreferencesSchema.optional(),
  }).strict().refine((value) => value.mode === 'enhanced' || (!value.provider && !value.stages?.includes('vision')), {
    message: 'Vision stage requires Enhanced AI Analysis mode',
  }),
]);
export const artifactQuery = z.object({
  runId: id.optional(), page: z.coerce.number().int().min(1).max(1_000_000).default(1),
}).strict();
const seconds = z.number().nonnegative();
export const momentInput = z.object({
  state: z.enum(['confirmed', 'rejected']).optional(), start: seconds.optional(), end: seconds.optional(),
}).strict().refine((data) => Object.keys(data).length > 0);

export const batchGenerateInput = z.object({
  idempotencyKey: z.string().trim().min(8).max(128),
  momentIds: z.array(id).min(1).max(MAX_BATCH_GENERATE_MOMENTS)
    .refine((items) => new Set(items).size === items.length, { message: 'Moment IDs must be unique' }),
  preferences: z.object({
    layout: z.enum(['gameplay_full', 'blur_fill']).default('gameplay_full'),
    autoCaptions: z.boolean().default(true),
    captionPresetId: z.enum(['classic-v1', 'bold-v1']).default('classic-v1'),
    brandKitId: id.nullable().default(null),
    applyBrandTemplate: z.boolean().default(false),
    applyWatermark: z.boolean().default(true),
    autoRender: z.boolean().default(true),
  }).strict().default({}),
  overrides: z.array(z.strictObject({
    momentId: id,
    start: seconds.optional(),
    end: seconds.optional(),
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(2000).optional(),
    hashtags: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  })).max(MAX_BATCH_GENERATE_MOMENTS).optional(),
}).strict();

const fraction = z.number().min(0).max(1);
const range = z.object({ start: seconds, end: seconds });
const word = z.object({ w: z.string().min(1).max(4096), s: seconds, e: seconds, c: fraction })
  .strict().refine((value) => value.e >= value.s);
const scene = range.extend({ index: z.number().int().nonnegative() }).strict();
const candidate = range.extend({ score: fraction }).strict();
const signals = z.object({
  version: z.literal('signals.v1'), duration: z.number().positive(), audioObservedBins: z.number().int().nonnegative(),
  signals: z.object({
    audio_energy: z.array(fraction), motion: z.array(fraction), transcript_hype: z.array(fraction),
  }).strict(),
  provisionalHype: z.array(fraction), candidates: z.array(candidate),
}).strict().superRefine((value, context) => {
  const bins = Math.ceil(value.duration);
  if (value.audioObservedBins > bins || [value.provisionalHype, ...Object.values(value.signals)]
    .some((series) => series.length !== bins) ||
    value.candidates.some(({ start, end }) => start >= end || end > value.duration)) {
    context.addIssue({ code: 'custom', message: 'Signal series or candidate bounds are invalid' });
  }
});
const indicator = z.enum(['wanted_indicator', 'police_vehicle', 'minimap', 'facecam', 'overlay_text']);
const frameLabel = z.object({
  event: z.enum(eventIds),
  intensity: z.number().min(0).max(10),
  confidence: fraction,
  visible: z.array(indicator),
  caption_idea: z.string().max(512),
  notes: z.string().max(1024),
}).strict();
const visionSample = z.object({
  frameIndex: z.number().int().nonnegative(),
  timestamp: seconds,
  label: frameLabel,
  confidenceLabel: z.literal('LOW-CONFIDENCE').optional(),
}).strict();
const provenanceField = z.object({
  source: z.enum(['ai', 'deterministic', 'fallback', 'unavailable']),
  provider: z.enum(['ollama', 'gemini']).nullable(), model: z.string().max(128).nullable(),
  requestedProvider: z.enum(['ollama', 'gemini']).nullable(), requestedModel: z.string().max(128).nullable(),
  requestedSucceeded: z.boolean(),
}).strict().refine(p => p.source === 'ai' ? p.requestedSucceeded && p.provider === p.requestedProvider && p.provider !== null : !p.requestedSucceeded && p.provider === null);
const metadataProvenance = z.object({ title: provenanceField, description: provenanceField, hashtags: provenanceField }).strict().optional();
const standardMoment = range.extend({
  candidateId: z.string().min(1).max(200), eventId: z.literal('none'),
  state: z.literal('suggested'), origin: z.literal('ai'), designation: z.literal('AI SUGGESTED'),
  components: z.object({ audio: fraction.optional(), transcript: fraction.optional(), motion: fraction.optional() })
    .strict().refine((value) => Object.keys(value).length > 0),
  visionConfidence: z.null(), finalScore: fraction, rerankStatus: z.literal('unavailable'),
  subScores: z.object({ hook: z.null(), flow: z.null(), payoff: z.null(), fit: z.null() }).strict(),
  reasons: z.array(z.string().max(1024)).min(1).max(32),
  metadataProvenance,
  suggestedTitle: z.string().max(160).nullable().optional(),
  suggestedDescription: z.string().max(1024).nullable().optional(),
  suggestedHashtags: z.array(z.string().max(64)).max(15).nullable().optional(),
}).strict();
const enhancedMoment = range.extend({
  candidateId: z.string().min(1).max(200), eventId: z.enum(eventIds),
  state: z.literal('suggested'), origin: z.literal('ai'), designation: z.literal('AI SUGGESTED'),
  components: z.object({
    audio: fraction.optional(), transcript: fraction.optional(), motion: fraction.optional(),
    vision: fraction.optional(), rerank: fraction.optional(),
  }).strict().refine((value) => Object.keys(value).length > 0),
  visionConfidence: fraction.nullable(), finalScore: fraction,
  rerankStatus: z.enum(['completed', 'not_selected', 'unavailable']),
  subScores: z.object({
    hook: fraction.nullable(), flow: fraction.nullable(), payoff: fraction.nullable(), fit: fraction.nullable(),
  }).strict(),
  reasons: z.array(z.string().max(1024)).min(1).max(32),
  confidenceLabel: z.literal('LOW-CONFIDENCE').optional(),
  metadataProvenance,
  suggestedTitle: z.string().max(160).nullable().optional(),
  suggestedDescription: z.string().max(1024).nullable().optional(),
  suggestedHashtags: z.array(z.string().max(64)).max(15).nullable().optional(),
}).strict();
const rerankSummarySchema = z.object({
  status: z.enum(['disabled', 'skipped', 'completed', 'partial', 'unavailable']),
  attempted: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  errors: z.array(z.string().max(512)),
  providerUsed: z.string().max(64).nullable().optional(),
  modelUsed: z.string().max(128).nullable().optional(),
  fallbackUsed: z.boolean().optional(),
  fallbackReason: z.string().max(512).nullable().optional(),
}).strict().optional();
const results = {
  transcribe: z.object({ words: z.array(word) }).strict(),
  scenes: z.object({ scenes: z.array(scene) }).strict().refine(({ scenes }) =>
    scenes.every(({ index, start, end }, i) => index === i && end > start &&
      (i === 0 || start >= scenes[i - 1].end))),
  signals,
  vision: z.object({
    videoHash: z.string().min(1).max(256),
    promptVersion: z.string().min(1).max(128),
    labels: z.array(visionSample),
    requestedFrames: z.number().int().nonnegative().optional(),
    providerUsed: z.string().max(64).nullable().optional(),
    modelUsed: z.string().max(128).nullable().optional(),
    coverage: z.object({
      sampledWindows: z.number().int().nonnegative(),
      totalWindows: z.number().int().nonnegative(),
    }).strict().optional(),
    failedFrames: z.array(z.object({
      frameIndex: z.number().int().nonnegative(),
      timestamp: seconds,
      error: z.string().max(512),
    }).strict()).optional(),
  }).strict(),
  scoreStandard: z.object({ version: z.literal('scoring.v1'), promptVersion: z.string(), videoId: id,
    providerUsed: z.string().max(64).nullable().optional(),
    modelUsed: z.string().max(128).nullable().optional(),
    rerankEnabled: z.literal(false), rerankSummary: rerankSummarySchema, moments: z.array(standardMoment),
    skipped: z.array(z.object({ candidateId: z.string(), reason: z.string() }).strict()),
  }).strict().refine(({ moments }) => new Set(moments.map((m) => m.candidateId)).size === moments.length),
  scoreEnhanced: z.object({ version: z.literal('scoring.v1'), promptVersion: z.string(), videoId: id,
    providerUsed: z.string().max(64).nullable().optional(),
    modelUsed: z.string().max(128).nullable().optional(),
    rerankEnabled: z.boolean(), rerankSummary: rerankSummarySchema, moments: z.array(enhancedMoment),
    skipped: z.array(z.object({ candidateId: z.string(), reason: z.string() }).strict()),
  }).strict().refine(({ moments }) => new Set(moments.map((m) => m.candidateId)).size === moments.length),
};

export function parseInput(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid analysis request');
  return result.data;
}

export function parseResult(stage, value, { mode = 'standard' } = {}) {
  const key = stage === 'score' ? (mode === 'enhanced' ? 'scoreEnhanced' : 'scoreStandard') : stage;
  const result = results[key].safeParse(value);
  if (!result.success) throw new Error(`Invalid ${stage} result from AI engine`);
  return result.data;
}
