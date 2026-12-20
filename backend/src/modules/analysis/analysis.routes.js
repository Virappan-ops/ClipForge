import { Router } from 'express';
import { analysisAdmission, renderAdmission } from '../../middleware/resourceAdmission.js';
import { AnalysisRun, Moment, Scene, SignalSet, Transcript, Video } from '../../models/media.js';
import { Short } from '../../models/shorts.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { HttpError } from '../../utils/httpError.js';
import { analyzeInput, artifactQuery, batchGenerateInput, momentInput, parseInput } from './analysis.validation.js';
import { artifactScope, editMoment, getAnalysisCapabilities, startAnalysis } from './analysis.service.js';
import { generateShortsBatch, getBatchStatus, listRunBatches, retryBatchFailedShorts } from '../shorts/batch.service.js';

export const analysisRouter = Router();
const ownedVideo = [requireAuth, requireOwned(Video)];
const videoScope = (request, response) => ({ userId: request.user._id, videoId: response.locals.resource._id });

export function publicRun(run) {
  if (!run) return null;
  const stagesList = Array.isArray(run.stages) ? run.stages : [];
  const requestedProvider = run.mode === 'enhanced' ? (run.params?.provider ?? 'ollama') : 'standard';
  const visionProvider = (run.vision?.labeledFrames ?? 0) > 0 ? run.vision?.providerUsed : null;
  const rerankCompleted = (run.rerank?.completed ?? 0) > 0;
  const rerankProvider = rerankCompleted ? run.rerank?.providerUsed : null;
  const providers = [...new Set([visionProvider, rerankProvider].filter(p => ['ollama', 'gemini'].includes(p)))];
  const scoreCompleted = stagesList.some(s => s.name === 'score' && s.status === 'completed');
  const baselineEvidence = scoreCompleted && (run.mode !== 'enhanced' || run.rerank?.providerUsed === 'baseline');
  const actualProvider = providers.length > 1 ? 'mixed' : providers[0] ?? (baselineEvidence ? 'baseline' : null);
  const fallbackUsed = Boolean(run.rerank?.fallbackUsed ||
    stagesList.some(s => ['failed', 'partial', 'unavailable'].includes(s.status) && ['vision', 'rerank'].includes(s.name)));
  const enhancementStatus = providers.length
    ? (fallbackUsed || !visionProvider || !rerankProvider ? 'partial' : 'successful')
    : baselineEvidence ? 'baseline' : run.status === 'failed' ? 'unavailable' : 'unknown';
  const base = {
    id: run._id,
    videoId: run.videoId,
    provider: run.mode === 'enhanced' ? run.params?.provider ?? 'ollama' : null,
    mode: run.mode || 'standard',
    weightsProfile: run.weightsProfile,
    preferences: run.params?.preferences ?? null,
    status: run.status,
    stages: stagesList.map(({ name, status, startedAt, endedAt, error }) => ({ name, status, startedAt, endedAt, error })),
    canRetry: run.status === 'failed' && !run.submitting,
    provenance: {
      requestedProvider,
      actualProvider,
      enhancementStatus,
      visionModel: run.vision?.modelUsed ?? null,
      rerankModel: run.rerank?.modelUsed ?? null,
      completedStages: stagesList.filter((s) => s.status === 'completed').map((s) => s.name),
      skippedStages: stagesList.filter((s) => ['skipped', 'unavailable'].includes(s.status)).map((s) => s.name),
      failedStages: stagesList.filter((s) => ['failed', 'partial'].includes(s.status)).map((s) => s.name),
      fallbackUsed,
      fallbackReason: run.vision?.error
        || run.rerank?.fallbackReason
        || run.rerank?.errors?.[0]
        || stagesList.find((s) => ['failed', 'partial'].includes(s.status) && s.error)?.error
        || null,
      visionCoverage: run.vision?.coverage ?? null,
    },
  };
  if (run.vision) {
    base.visionSummary = {
      requestedFrames: run.vision.requestedFrames ?? 0,
      labeledFrames: run.vision.labeledFrames ?? (run.vision.labels?.length ?? 0),
      failedCount: run.vision.failedFrames?.length ?? 0,
      promptVersion: run.vision.promptVersion ?? null,
      providerUsed: run.vision.providerUsed ?? null,
      modelUsed: run.vision.modelUsed ?? null,
      coverage: run.vision.coverage ?? null,
      error: run.vision.error ?? null,
    };
  }
  if (run.rerank) {
    base.rerankSummary = {
      status: run.rerank.status,
      attempted: run.rerank.attempted ?? 0,
      completed: run.rerank.completed ?? 0,
      failed: run.rerank.failed ?? 0,
      providerUsed: run.rerank.providerUsed ?? null,
      modelUsed: run.rerank.modelUsed ?? null,
      fallbackUsed: Boolean(run.rerank.fallbackUsed),
      errors: run.rerank.errors ?? [],
    };
  }
  return base;
}

analysisRouter.get('/analysis/capabilities', requireAuth, async (request, response) => {
  const engine = request.app.get('engineClient');
  response.json(await getAnalysisCapabilities(engine ? { engine } : {}));
});

async function selectRun(key, runId) {
  const run = await AnalysisRun.findOne(runId ? { ...key, _id: runId } : key).sort({ createdAt: -1, _id: -1 }).lean();
  if (runId && !run) throw new HttpError(404, 'NOT_FOUND', 'Analysis run not found');
  return run;
}

analysisRouter.post('/videos/:id/analyze', ownedVideo, analysisAdmission, async (request, response) => {
  const parsed = parseInput(analyzeInput, request.body ?? {});
  const run = await startAnalysis(videoScope(request, response), parsed);
  response.status(202).json({ analysis: publicRun(run) });
});

analysisRouter.get('/videos/:id/analysis', ownedVideo, async (request, response) => {
  const { runId } = parseInput(artifactQuery, request.query);
  response.json({ analysis: publicRun(await selectRun(videoScope(request, response), runId)) });
});

function completedScope(run, stage) {
  if (!run || (!run.params?.inputs?.[stage] &&
      !run.stages.some(({ name, status }) => name === stage && status === 'completed'))) return null;
  return artifactScope(run, stage);
}

analysisRouter.get('/videos/:id/transcript', ownedVideo, async (request, response) => {
  const { runId, page } = parseInput(artifactQuery, request.query);
  const scope = completedScope(await selectRun(videoScope(request, response), runId), 'transcribe');
  if (!scope) return response.json({ words: [], page, hasMore: false });
  const rows = await Transcript.find({ ...scope, chunkIndex: { $gte: page - 1, $lte: page } })
    .sort({ chunkIndex: 1 }).lean();
  const chunk = rows.find(({ chunkIndex }) => chunkIndex === page - 1);
  return response.json({ words: (chunk?.words ?? []).map(({ w, s, e, c }) => ({ w, s, e, c })),
    page, hasMore: rows.some(({ chunkIndex }) => chunkIndex === page) });
});

analysisRouter.get('/videos/:id/scenes', ownedVideo, async (request, response) => {
  const { runId } = parseInput(artifactQuery, request.query);
  const scope = completedScope(await selectRun(videoScope(request, response), runId), 'scenes');
  const scenes = scope ? await Scene.find(scope).sort({ index: 1 }).select('index start end -_id').lean() : [];
  response.json({ scenes });
});

analysisRouter.get('/videos/:id/signals', ownedVideo, async (request, response) => {
  const { runId } = parseInput(artifactQuery, request.query);
  const scope = completedScope(await selectRun(videoScope(request, response), runId), 'signals');
  const row = scope && await SignalSet.findOne(scope).lean();
  response.json({ analysis: row?.artifact ?? null });
});

function publicMoment(moment) {
  const data = moment.toObject?.() ?? moment;
  return { ...data, designation: data.state === 'confirmed' ? null : 'AI SUGGESTED' };
}

analysisRouter.get('/videos/:id/moments', ownedVideo, async (request, response) => {
  const { runId } = parseInput(artifactQuery, request.query);
  const key = videoScope(request, response);
  const scope = completedScope(await selectRun(key, runId), 'score');
  if (!scope) return response.json({ moments: [] });
  const [moments, activeShorts] = await Promise.all([
    Moment.find(scope).sort({ score: -1, start: 1, candidateId: 1 }).lean(),
    Short.find({
      userId: key.userId,
      videoId: key.videoId,
      renderKind: { $ne: 'brand' },
      variantOf: { $exists: false },
      status: { $ne: 'rejected' },
      delivery: { $exists: true },
    }).select('_id momentId status title sourceStart sourceEnd generationBatchId').lean(),
  ]);
  const byMoment = new Map(activeShorts.filter((s) => s.momentId).map((s) => [String(s.momentId), s]));
  return response.json({
    moments: moments.map((moment) => {
      const m = publicMoment(moment);
      const exact = byMoment.get(String(moment._id)) ?? null;
      const mDur = Math.max(1e-6, (m.end ?? 0) - (m.start ?? 0));
      const overlaps = activeShorts
        .filter((s) => {
          if (exact && String(s._id) === String(exact._id)) return false;
          if (!Number.isFinite(s.sourceStart) || !Number.isFinite(s.sourceEnd) || s.sourceEnd <= s.sourceStart) return false;
          const intersection = Math.min(m.end, s.sourceEnd) - Math.max(m.start, s.sourceStart);
          if (intersection <= 0) return false;
          const sDur = Math.max(1e-6, s.sourceEnd - s.sourceStart);
          return intersection / Math.min(mDur, sDur) >= 0.5;
        })
        .map((s) => ({ id: String(s._id), status: s.status, title: s.title, sourceStart: s.sourceStart, sourceEnd: s.sourceEnd }));
      return {
        ...m,
        existingShort: exact
          ? { id: String(exact._id), status: exact.status, title: exact.title, sourceStart: exact.sourceStart, sourceEnd: exact.sourceEnd }
          : null,
        overlappingShorts: overlaps,
      };
    }),
  });
});

analysisRouter.patch('/moments/:id', requireAuth, requireOwned(Moment), async (request, response) => {
  const patch = parseInput(momentInput, request.body);
  const updated = await editMoment(request.user._id, response.locals.resource, patch);
  if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Moment not found');
  response.json({ moment: publicMoment(updated) });
});

function checkObjectIdParam(value) {
  if (!/^[a-f\d]{24}$/i.test(String(value || ''))) {
    throw new HttpError(404, 'NOT_FOUND', 'Resource not found');
  }
  return value;
}

analysisRouter.post('/analysis/:runId/generate-shorts', requireAuth, renderAdmission, async (request, response) => {
  const runId = checkObjectIdParam(request.params.runId);
  const input = parseInput(batchGenerateInput, request.body ?? {});
  const { batch, created } = await generateShortsBatch(request.user._id, runId, input, request.accountOperationToken);
  response.status(created ? 202 : 200).json({ batch });
});

analysisRouter.get('/analysis/:runId/batches', requireAuth, async (request, response) => {
  const runId = checkObjectIdParam(request.params.runId);
  const batches = await listRunBatches(request.user._id, runId);
  response.json({ batches });
});

analysisRouter.get('/batches/:batchId', requireAuth, async (request, response) => {
  const batchId = checkObjectIdParam(request.params.batchId);
  const batch = await getBatchStatus(request.user._id, batchId);
  response.json({ batch });
});

analysisRouter.post('/analysis/:runId/batches/:batchId/retry-failed', requireAuth, renderAdmission, async (request, response) => {
  const runId = checkObjectIdParam(request.params.runId);
  const batchId = checkObjectIdParam(request.params.batchId);
  const batch = await retryBatchFailedShorts(request.user._id, runId, batchId, request.accountOperationToken);
  response.json({ batch });
});
