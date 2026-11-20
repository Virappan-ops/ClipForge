import { z } from 'zod';
import { HttpError } from '../../utils/httpError.js';

export const stages = ['transcribe', 'scenes', 'signals', 'score'];
export const unavailable = {
  vision: 'Live vision is disabled for AI Studio analysis',
  rerank: 'Live reranking is disabled for AI Studio analysis',
};
export const prerequisites = {
  transcribe: [], scenes: [], signals: ['transcribe'], score: ['transcribe', 'scenes', 'signals'],
};

const id = z.string().regex(/^[a-f\d]{24}$/i);
export const analyzeInput = z.union([
  z.object({ retryRunId: id }).strict(),
  z.object({
    stages: z.array(z.enum(stages)).min(1).max(4).refine((items) => new Set(items).size === items.length).optional(),
    weightsProfile: z.literal('edited_youtube').default('edited_youtube'),
  }).strict(),
]);
export const artifactQuery = z.object({
  runId: id.optional(), page: z.coerce.number().int().min(1).max(1_000_000).default(1),
}).strict();
const seconds = z.number().nonnegative();
export const momentInput = z.object({
  state: z.enum(['confirmed', 'rejected']).optional(), start: seconds.optional(), end: seconds.optional(),
}).strict().refine((data) => Object.keys(data).length > 0);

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
const moment = range.extend({
  candidateId: z.string().min(1).max(200), eventId: z.literal('none'),
  state: z.literal('suggested'), origin: z.literal('ai'), designation: z.literal('AI SUGGESTED'),
  components: z.object({ audio: fraction.optional(), transcript: fraction.optional(), motion: fraction.optional() })
    .strict().refine((value) => Object.keys(value).length > 0),
  visionConfidence: z.null(), finalScore: fraction, rerankStatus: z.literal('unavailable'),
  subScores: z.object({ hook: z.null(), flow: z.null(), payoff: z.null(), fit: z.null() }).strict(),
  reasons: z.array(z.string().max(1024)).min(1).max(32),
}).strict();
const results = {
  transcribe: z.object({ words: z.array(word) }).strict(),
  scenes: z.object({ scenes: z.array(scene) }).strict().refine(({ scenes }) =>
    scenes.every(({ index, start, end }, i) => index === i && end > start &&
      (i === 0 || start >= scenes[i - 1].end))),
  signals,
  score: z.object({ version: z.literal('scoring.v1'), promptVersion: z.string(), videoId: id,
    rerankEnabled: z.literal(false), moments: z.array(moment),
    skipped: z.array(z.object({ candidateId: z.string(), reason: z.string() }).strict()),
  }).strict().refine(({ moments }) => new Set(moments.map((m) => m.candidateId)).size === moments.length),
};

export function parseInput(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid analysis request');
  return result.data;
}

export function parseResult(stage, value) {
  const result = results[stage].safeParse(value);
  if (!result.success) throw new Error(`Invalid ${stage} result from AI engine`);
  return result.data;
}
