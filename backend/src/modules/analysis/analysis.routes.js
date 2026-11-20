import { Router } from 'express';
import { AnalysisRun, Moment, Scene, SignalSet, Transcript, Video } from '../../models/media.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { HttpError } from '../../utils/httpError.js';
import { analyzeInput, artifactQuery, momentInput, parseInput } from './analysis.validation.js';
import { artifactScope, editMoment, startAnalysis } from './analysis.service.js';

export const analysisRouter = Router();
const ownedVideo = [requireAuth, requireOwned(Video)];
const videoScope = (request, response) => ({ userId: request.user._id, videoId: response.locals.resource._id });

function publicRun(run) {
  if (!run) return null;
  return { id: run._id, videoId: run.videoId, weightsProfile: run.weightsProfile, status: run.status,
    stages: run.stages.map(({ name, status, startedAt, endedAt, error }) => ({ name, status, startedAt, endedAt, error })),
    canRetry: run.status === 'failed' && !run.submitting };
}

async function selectRun(key, runId) {
  const run = await AnalysisRun.findOne(runId ? { ...key, _id: runId } : key).sort({ createdAt: -1, _id: -1 }).lean();
  if (runId && !run) throw new HttpError(404, 'NOT_FOUND', 'Analysis run not found');
  return run;
}

analysisRouter.post('/videos/:id/analyze', ownedVideo, async (request, response) => {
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
  const scope = completedScope(await selectRun(videoScope(request, response), runId), 'score');
  const moments = scope ? await Moment.find(scope).sort({ score: -1, start: 1, candidateId: 1 }).lean() : [];
  response.json({ moments: moments.map(publicMoment) });
});

analysisRouter.patch('/moments/:id', requireAuth, requireOwned(Moment), async (request, response) => {
  const patch = parseInput(momentInput, request.body);
  const updated = await editMoment(request.user._id, response.locals.resource, patch);
  if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Moment not found');
  response.json({ moment: publicMoment(updated) });
});
