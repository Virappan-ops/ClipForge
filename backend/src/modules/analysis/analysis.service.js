import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { AnalysisRun, Moment, Scene, SignalSet, Transcript, Video, VideoDeletionJournal } from '../../models/media.js';
import { assertStoredPath } from '../videos/videos.storage.js';
import { claimVideoLease, heartbeatVideoLease, releaseVideoLease } from '../../jobs/videoLease.js';
import { HttpError } from '../../utils/httpError.js';
import { prerequisites, stages, unavailable } from './analysis.validation.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const engineRoot = path.resolve(repoRoot, process.env.MEDIA_ROOT || 'media');
const bsonBudget = 15 * 1024 * 1024; // Leave room for Mongoose timestamps, BSON _id and update metadata.
const wordsPerChunk = 2000;
export const activeStatuses = ['queued', 'processing', 'retrying'];

export async function withAnalysisLease({ userId, videoId }, work, workerSignal) {
  const lease = await claimVideoLease(userId, videoId, 'analyze');
  const controller = new AbortController();
  const signal = workerSignal ? AbortSignal.any([controller.signal, workerSignal]) : controller.signal;
  const heartbeat = heartbeatVideoLease(lease, (error) => controller.abort(error));
  try {
    signal.throwIfAborted();
    return await work(async () => {
      await heartbeat.verify();
      signal.throwIfAborted();
    }, signal);
  } finally {
    try { await heartbeat.stop(); }
    finally { await releaseVideoLease(lease); }
  }
}

export async function availableVideo({ userId, videoId }) {
  const [video, journal] = await Promise.all([
    Video.findOne({ _id: videoId, userId }).lean(), VideoDeletionJournal.exists({ userId, videoId }),
  ]);
  if (journal || video?.status === 'deleting') {
    throw new HttpError(409, 'DELETE_IN_PROGRESS', 'Video deletion is in progress or needs recovery');
  }
  if (!video) throw new HttpError(404, 'NOT_FOUND', 'Video not found');
  return video;
}

function enginePath(absolute, extension) {
  if (typeof absolute !== 'string' || !path.isAbsolute(absolute) || path.extname(absolute) !== extension) {
    throw new HttpError(409, 'INGEST_REQUIRED', 'Analysis requires the ingested WAV and MP4 proxy');
  }
  assertStoredPath(absolute);
  const relative = path.relative(engineRoot, absolute);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Ingest media falls outside AI engine MEDIA_ROOT');
  }
  return relative.split(path.sep).join('/');
}

function sourceOf(video) {
  return { audio: enginePath(video.audioPath, '.wav'), proxy: enginePath(video.proxyPath, '.mp4'),
    hash: video.ingest?.source?.sha256 ?? null };
}

export function assertSource(run, video) {
  const current = sourceOf(video);
  if (Object.entries(current).some(([key, value]) => run.params.source[key] !== value)) {
    throw new Error('Analysis inputs changed after the run was queued');
  }
}

export async function startAnalysis(key, input) {
  return withAnalysisLease(key, async (verify) => {
    const video = await availableVideo(key);
    const source = sourceOf(video);
    if (await AnalysisRun.exists({ ...key, status: { $in: activeStatuses } })) {
      throw new HttpError(409, 'ANALYSIS_IN_PROGRESS', 'This video already has active analysis');
    }
    if (await AnalysisRun.exists({ ...key, ...(input.retryRunId ? { _id: { $ne: input.retryRunId } } : {}), $or: [
      { submitting: true }, { engineJobId: { $exists: true }, engineCompleted: { $ne: true } },
    ] })) {
      throw new HttpError(409, 'ANALYSIS_NEEDS_RECOVERY', 'An earlier AI engine job may still be running');
    }
    if (input.retryRunId) {
      const run = await AnalysisRun.findOne({ ...key, _id: input.retryRunId });
      if (!run) throw new HttpError(404, 'NOT_FOUND', 'Analysis run not found');
      if (run.status !== 'failed' || run.submitting) {
        throw new HttpError(409, 'RETRY_UNAVAILABLE', 'Analysis cannot safely retry from its current state');
      }
      assertSource(run, video);
      await verify();
      const updated = await AnalysisRun.findOneAndUpdate({ ...key, _id: run.id, status: 'failed' },
        { $set: { status: 'queued' }, $inc: { delivery: 1 } }, { returnDocument: 'after' });
      if (!updated) throw new HttpError(409, 'RETRY_UNAVAILABLE', 'Analysis changed before retry');
      return updated;
    }
    const selected = stages.filter((stage) => !input.stages || input.stages.includes(stage));
    const inputs = {};
    for (const dependency of new Set(selected.flatMap((stage) => prerequisites[stage]))) {
      if (selected.includes(dependency)) continue;
      const previous = await AnalysisRun.findOne({ ...key, 'params.source': source,
        stages: { $elemMatch: { name: dependency, status: 'completed' } } }).sort({ createdAt: -1 }).lean();
      if (!previous) throw new HttpError(409, 'ANALYSIS_PREREQUISITE', `Complete ${dependency} first`);
      inputs[dependency] = previous._id;
    }
    await verify();
    return AnalysisRun.create({ ...key, weightsProfile: input.weightsProfile,
      params: { stages: selected, inputs, source }, delivery: 1, status: 'queued',
      stages: [...selected.map((name) => ({ name, status: 'pending' })),
        ...Object.entries(unavailable).map(([name, error]) => ({ name, status: 'unavailable', error }))] });
  });
}

export function artifactScope(run, stage) {
  return { userId: run.userId, videoId: run.videoId, analysisRunId: run.params?.inputs?.[stage] ?? run._id };
}

async function readWords(run) {
  const chunks = await Transcript.find(artifactScope(run, 'transcribe')).sort({ chunkIndex: 1 }).lean();
  if (!chunks.length) throw new Error('Completed transcript artifact is missing');
  return chunks.flatMap(({ words }) => words.map(({ w, s, e, c }) => ({ w, s, e, c })));
}

export async function enginePayload(run, stage) {
  const { audio, proxy } = run.params.source;
  const base = { type: stage, videoId: String(run.videoId) };
  if (stage === 'transcribe' || stage === 'scenes') return { ...base, paths: [stage === 'transcribe' ? audio : proxy] };
  const words = await readWords(run);
  if (stage === 'signals') return { ...base, paths: [audio, proxy], params: { words } };
  const [signalSet, sceneRows] = await Promise.all([
    SignalSet.findOne(artifactScope(run, 'signals')).lean(),
    Scene.find(artifactScope(run, 'scenes')).sort({ index: 1 }).lean(),
  ]);
  if (!signalSet?.artifact) throw new Error('Completed signal artifact is missing');
  return { ...base, params: { analysis: signalSet.artifact, words, rerank: false,
    scenes: sceneRows.map(({ index, start, end }) => ({ index, start, end })) } };
}

function checkBson(record) {
  if (mongoose.mongo.BSON.calculateObjectSize(record) > bsonBudget) {
    throw new Error('Analysis artifact exceeds safe BSON size limit');
  }
}

export async function saveArtifact(run, stage, result, payload, verify, engineJobId) {
  const key = { userId: run.userId, videoId: run.videoId, analysisRunId: run._id };
  let model, index, rows;
  switch (stage) {
    case 'transcribe':
      model = Transcript;
      index = 'chunkIndex';
      rows = [];
      for (let offset = 0; offset < result.words.length || offset === 0; offset += wordsPerChunk) {
        rows.push({ chunkIndex: rows.length, words: result.words.slice(offset, offset + wordsPerChunk) });
      }
      break;
    case 'scenes':
      model = Scene;
      index = 'index';
      rows = result.scenes;
      break;
    case 'signals':
      model = SignalSet;
      rows = [{ version: 1, artifact: result }];
      break;
    case 'score': {
      if (result.videoId !== String(run.videoId)) throw new Error('Score result has the wrong video ID');
      model = Moment;
      index = 'candidateId';
      const candidateIds = new Set(payload.params.analysis.candidates.map((_, i) =>
        'candidate-' + String(i).padStart(8, '0')));
      rows = result.moments.map(({ eventId, visionConfidence, finalScore, components, candidateId, start, end,
        subScores, reasons, rerankStatus }) => {
        checkBounds(start, end, payload.params.analysis.duration, payload.params.words);
        if (!candidateIds.has(candidateId)) throw new Error('Score result has an unknown candidate ID');
        return { candidateId, start, end, subScores, reasons, rerankStatus, category: eventId,
          origin: 'ai', state: 'suggested', confidence: visionConfidence, score: finalScore, signals: components };
      });
      break;
    }
    default: throw new Error('Invalid analysis stage');
  }
  // Persist an immutable result identity before writing any rows; retries cannot
  // mix two engine executions if the first result expires after a partial write.
  for (const row of rows) checkBson({ ...key, ...row });
  await verify();
  const checkpoint = await AnalysisRun.updateOne({ userId: run.userId, videoId: run.videoId, _id: run._id,
    delivery: run.delivery, 'stages.name': stage,
    stages: { $elemMatch: { name: stage, $or: [
      { artifactJobId: engineJobId }, { artifactJobId: { $exists: false } },
    ] } } }, { $set: { 'stages.$[stage].artifactJobId': engineJobId } },
  { arrayFilters: [{ 'stage.name': stage }] });
  if (checkpoint.matchedCount !== 1) throw new Error('Analysis artifact identity changed');
  for (const row of rows) {
    await verify();
    const filter = index ? { ...key, [index]: row[index] } : key;
    const now = new Date();
    await model.updateOne(filter, { $setOnInsert: { ...key, ...row, createdAt: now, updatedAt: now } },
    { upsert: true, timestamps: false,
      runValidators: true });
  }
}

export function checkBounds(start, end, duration, words) {
  if (start < 0 || end > duration || end - start < 15 || end - start > 59 ||
      words.some(({ s, e }) => (s < start && start < e) || (s < end && end < e))) {
    throw new HttpError(400, 'INVALID_MOMENT_BOUNDS', 'Use a 15–59 second source range with whole words');
  }
}

export async function editMoment(userId, moment, patch) {
  const key = { userId, videoId: moment.videoId };
  return withAnalysisLease(key, async (verify) => {
    await availableVideo(key);
    const run = await AnalysisRun.findOne({ ...key, _id: moment.analysisRunId,
      stages: { $elemMatch: { name: 'score', status: 'completed' } } }).lean();
    if (!run) throw new HttpError(404, 'NOT_FOUND', 'Completed analysis not found');
    const current = await Moment.findOne({ ...key, _id: moment._id }).lean();
    if (!current) throw new HttpError(404, 'NOT_FOUND', 'Moment not found');
    if (patch.start !== undefined || patch.end !== undefined) {
      const [signals, words] = await Promise.all([
        SignalSet.findOne(artifactScope(run, 'signals')).lean(), readWords(run),
      ]);
      if (!signals?.artifact) throw new Error('Completed signal artifact is missing');
      checkBounds(patch.start ?? current.start, patch.end ?? current.end, signals.artifact.duration, words);
    }
    await verify();
    return Moment.findOneAndUpdate({ ...key, _id: moment._id }, { $set: patch }, { returnDocument: 'after' });
  });
}
