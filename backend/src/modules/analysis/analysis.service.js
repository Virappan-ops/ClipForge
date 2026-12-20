import path from 'node:path';
import { env } from '../../config/env.js';
import { reserveEnhancedAnalysis } from './analysis.budget.js';
import { storage } from '../../config/storage.js';
import mongoose from 'mongoose';
import { AnalysisRun, Moment, Scene, SignalSet, Transcript, Video, VideoDeletionJournal } from '../../models/media.js';
import { BrandKit } from '../../models/brand.js';
import { assertStoredPath } from '../videos/videos.storage.js';
import { createEngineClient } from '../../jobs/aiEngineClient.js';
import { claimVideoLease, heartbeatVideoLease, releaseVideoLease } from '../../jobs/videoLease.js';
import { HttpError } from '../../utils/httpError.js';
import { enhancedStages, prerequisites, resolveGenerationDurationRange, standardStages, unavailable } from './analysis.validation.js';

const engineRoot = storage.root;
const bsonBudget = 15 * 1024 * 1024; // Leave room for Mongoose timestamps, BSON _id and update metadata.
const wordsPerChunk = 2000;
export const activeStatuses = ['queued', 'processing', 'retrying'];

export function selectedAnalysisProvider(provider) {
  const selected = provider ?? env.analysisDefaultProvider;
  if (!['ollama', 'gemini'].includes(selected)) throw new HttpError(400, 'INVALID_PROVIDER', 'Unsupported analysis provider');
  return selected;
}

function boundedInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export const analysisLimits = Object.freeze({
  visionMaxFrames: boundedInt('ANALYSIS_VISION_MAX_FRAMES', 8, 1, 160),
  rerankBatchSize: boundedInt('ANALYSIS_RERANK_BATCH_SIZE', 5, 1, 15),
  rerankLimit: boundedInt('ANALYSIS_RERANK_LIMIT', 15, 1, 15),
});

export async function getAnalysisCapabilities({ engine = createEngineClient(), signal } = {}) {
  try {
    const health = await engine.health(signal);
    const ollama = health?.providers?.ollama ?? {};
    const availableModels = Array.isArray(ollama.availableModels) ? ollama.availableModels : [];
    const configuredModels = ollama.configuredModels ?? {};
    const providerStatus = ollama.status || 'unavailable';
    const gpuStatus = health?.gpuLock || (providerStatus === 'available' ? 'idle' : 'unavailable');
    const ollamaReachable = typeof health?.ollamaReachable === 'boolean'
      ? health.ollamaReachable
      : (availableModels.length > 0 || providerStatus === 'available');

    const inspectModel = (label, modelName) => {
      if (!modelName) {
        return {
          configured: false, model: null, available: false, status: 'unavailable',
          reasonCode: 'model_unconfigured',
          reason: `${label} model is not configured in AI engine`,
        };
      }
      if (!ollamaReachable) {
        return {
          configured: true, model: modelName, available: false, status: 'unavailable',
          reasonCode: 'provider_unavailable',
          reason: 'Ollama provider is unreachable or timed out',
        };
      }
      if (!availableModels.includes(modelName)) {
        return {
          configured: true, model: modelName, available: false, status: 'missing_model',
          reasonCode: 'missing_model',
          reason: `${label} model "${modelName}" is missing in Ollama`,
        };
      }
      if (gpuStatus === 'recovery_required') {
        return {
          configured: true, model: modelName, available: false, status: 'recovery_required',
          reasonCode: 'gpu_recovery_required',
          reason: 'Shared GPU lock requires offline recovery after Redis or worker restart',
        };
      }
      if (gpuStatus === 'busy') {
        return {
          configured: true, model: modelName, available: false, status: 'busy',
          reasonCode: 'gpu_busy',
          reason: 'Shared GPU lock is currently busy with another job',
        };
      }
      if (gpuStatus !== 'idle') {
        return {
          configured: true, model: modelName, available: false, status: 'unavailable',
          reasonCode: 'provider_unavailable',
          reason: 'Ollama provider or shared GPU lock is unavailable',
        };
      }
      return {
        configured: true, model: modelName, available: true, status: 'available',
        reasonCode: null, reason: null,
      };
    };

    const rawGemini = health?.providers?.gemini;
    const inspectGemini = (provider) => {
      if (!provider) {
        return {
          status: 'unavailable', configured: false, available: false, model: null,
          availableModels: [], configuredModels: {},
          reasonCode: 'provider_unavailable', reason: 'Gemini provider status is unavailable',
        };
      }
      const availableList = Array.isArray(provider.availableModels) ? provider.availableModels : [];
      const configuredModel = provider.configuredModels?.model ?? null;
      const status = provider.status || 'unavailable';
      const configured = Boolean(configuredModel) && status !== 'unconfigured';
      const normalizedModel = configuredModel?.replace(/^models\//, '') ?? null;
      const modelListed = Boolean(normalizedModel && availableList.includes(normalizedModel));
      if (status === 'unconfigured') {
        return {
          ...provider, configured: false, available: false, model: configuredModel,
          reasonCode: 'provider_unconfigured',
          reason: 'GEMINI_API_KEY or GEMINI_MODEL is not configured in AI engine',
        };
      }
      if (status === 'available') {
        return {
          ...provider, configured: true, available: true, model: configuredModel,
          reasonCode: null, reason: null,
        };
      }
      const missingModel = Boolean(normalizedModel && availableList.length > 0 && !modelListed);
      return {
        ...provider, configured, available: false, model: configuredModel,
        reasonCode: missingModel ? 'missing_model' : 'provider_unavailable',
        reason: missingModel
          ? `Gemini model "${configuredModel}" is not listed in available account models`
          : 'Gemini API is currently unreachable or returned an error',
      };
    };

    const vision = inspectModel('Vision', configuredModels.vision);
    const rerank = inspectModel('Rerank', configuredModels.text);
    const gemini = inspectGemini(rawGemini);
    return {
      modes: ['standard', 'enhanced'],
      defaultMode: 'standard',
      defaultProvider: env.analysisDefaultProvider,
      engineReachable: true,
      gemini,
      ollamaReachable,
      gpu: { status: gpuStatus, memory: health?.gpuMemoryMiB ?? null },
      limits: analysisLimits,
      capabilities: { vision, rerank },
      enhancedAvailable: Boolean(vision.available && rerank.available),
    };
  } catch (error) {
    const reason = String(error?.message || 'AI engine unreachable');
    return {
      modes: ['standard', 'enhanced'],
      defaultMode: 'standard',
      defaultProvider: env.analysisDefaultProvider,
      engineReachable: false,
      gemini: {
        status: 'unavailable', configured: false, available: false, model: null,
        availableModels: [], configuredModels: {},
        reasonCode: 'engine_unreachable', reason,
      },
      ollamaReachable: false,
      gpu: { status: 'unavailable', memory: null },
      limits: analysisLimits,
      capabilities: {
        vision: {
          configured: false, model: null, available: false, status: 'unavailable',
          reasonCode: 'engine_unreachable', reason,
        },
        rerank: {
          configured: false, model: null, available: false, status: 'unavailable',
          reasonCode: 'engine_unreachable', reason,
        },
      },
      enhancedAvailable: false,
    };
  }
}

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
      const mode = run.mode || 'standard';
      if (mode === 'enhanced') await reserveEnhancedAnalysis(key.userId);
      const resetStages = run.stages.map((stage) => {
        const plain = stage.toObject?.() ?? stage;
        if (mode === 'enhanced' && ((plain.name === 'vision' && plain.status !== 'completed') || plain.name === 'rerank')) {
          return { name: plain.name, status: 'pending', error: '' };
        }
        if (plain.status === 'failed' || plain.status === 'retrying') {
          return { name: plain.name, status: 'pending', error: '',
            ...(plain.artifactJobId ? { artifactJobId: plain.artifactJobId } : {}) };
        }
        return plain;
      });
      const updated = await AnalysisRun.findOneAndUpdate({ ...key, _id: run.id, status: 'failed' },
        { $set: { status: 'queued', stages: resetStages }, $inc: { delivery: 1 } }, { returnDocument: 'after' });
      if (!updated) throw new HttpError(409, 'RETRY_UNAVAILABLE', 'Analysis changed before retry');
      return updated;
    }
    const mode = input.mode ?? 'standard';
    const allowedStages = mode === 'enhanced' ? enhancedStages : standardStages;
    const selected = allowedStages.filter((stage) => !input.stages || input.stages.includes(stage));
    const inputs = {};
    for (const dependency of new Set(selected.flatMap((stage) => prerequisites[stage]))) {
      if (selected.includes(dependency)) continue;
      const previous = await AnalysisRun.findOne({ ...key, 'params.source': source,
        stages: { $elemMatch: { name: dependency, status: 'completed' } } }).sort({ createdAt: -1 }).lean();
      if (!previous) throw new HttpError(409, 'ANALYSIS_PREREQUISITE', `Complete ${dependency} first`);
      inputs[dependency] = previous._id;
    }
    const preferences = input.preferences
      ? {
        ...input.preferences,
        resolvedDuration: resolveGenerationDurationRange(input.preferences),
      }
      : null;
    if (preferences?.brandKitId) {
      const kitOwned = await BrandKit.exists({ userId: key.userId, _id: preferences.brandKitId });
      if (!kitOwned) throw new HttpError(404, 'NOT_FOUND', 'Selected brand kit unavailable');
    }
    await verify();
    const initialStages = mode === 'enhanced'
      ? [...selected.map((name) => ({ name, status: 'pending' })),
        { name: 'rerank', status: selected.includes('score') ? 'pending' : 'unavailable',
          error: selected.includes('score') ? '' : 'Reranking was not selected' }]
      : [...selected.map((name) => ({ name, status: 'pending' })),
        ...Object.entries(unavailable).map(([name, error]) => ({ name, status: 'unavailable', error }))];
    const provider = mode === 'enhanced' ? selectedAnalysisProvider(input.provider) : null;
    if (mode === 'enhanced') await reserveEnhancedAnalysis(key.userId);
    return AnalysisRun.create({ ...key, mode, weightsProfile: input.weightsProfile,
      params: {
        ...(mode === 'enhanced' && { provider }),
        ...(preferences ? { preferences } : {}),
        stages: selected,
        inputs,
        source,
      },
      delivery: 1,
      status: 'queued',
      stages: initialStages });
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
  if (stage === 'vision') {
    const signalSet = await SignalSet.findOne(artifactScope(run, 'signals')).lean();
    if (!signalSet?.artifact) throw new Error('Completed signal artifact is missing');
    const explicitMax = process.env.ANALYSIS_VISION_MAX_FRAMES !== undefined && process.env.ANALYSIS_VISION_MAX_FRAMES !== '';
    const dur = signalSet.artifact.duration || 0;
    const candCount = signalSet.artifact.candidates?.length || 0;
    const adaptiveMax = Math.min(24, Math.max(analysisLimits.visionMaxFrames, Math.ceil(dur / 90) * 2, Math.min(24, candCount * 2)));
    const maxFrames = explicitMax ? analysisLimits.visionMaxFrames : adaptiveMax;
    return {
      type: 'vision_labels',
      videoId: String(run.videoId),
      paths: [proxy],
      params: {
        windows: signalSet.artifact.candidates.map(({ start, end, score }) => ({ start, end, score })),
        maxFrames,
        allowPartial: true,
        useOllamaOnly: run.params.provider !== 'gemini',
        ...(run.params.provider === 'gemini' && { provider: 'gemini' }),
      },
    };
  }
  const words = await readWords(run);
  if (stage === 'signals') return { ...base, paths: [audio, proxy], params: { words } };
  const [signalSet, sceneRows] = await Promise.all([
    SignalSet.findOne(artifactScope(run, 'signals')).lean(),
    Scene.find(artifactScope(run, 'scenes')).sort({ index: 1 }).lean(),
  ]);
  if (!signalSet?.artifact) throw new Error('Completed signal artifact is missing');
  const enhanced = (run.mode || 'standard') === 'enhanced';
  const labels = enhanced && Array.isArray(run.vision?.labels) ? run.vision.labels : [];
  const profile = run.params?.preferences?.contentProfile || (['gaming', 'podcast', 'general'].includes(run.weightsProfile) ? run.weightsProfile : 'edited_youtube');
  const resolvedDur = run.params?.preferences?.resolvedDuration;
  return {
    ...base,
    params: {
      analysis: signalSet.artifact,
      words,
      profile,
      deduplicateOverlap: true,
      qualityScoring: true,
      ...(resolvedDur ? {
        minClipSeconds: Math.max(15, Math.min(59, resolvedDur.minDuration ?? 15)),
        maxClipSeconds: Math.max(15, Math.min(59, resolvedDur.maxDuration ?? 59)),
      } : {}),
      rerank: enhanced,
      ...(enhanced ? {
        ...(run.params.provider === 'gemini' && { provider: 'gemini' }),
        labels,
        rerankBatchSize: analysisLimits.rerankBatchSize,
        rerankLimit: analysisLimits.rerankLimit,
      } : {}),
      scenes: sceneRows.map(({ index, start, end }) => ({ index, start, end })),
    },
  };
}

function checkBson(record) {
  if (mongoose.mongo.BSON.calculateObjectSize(record) > bsonBudget) {
    throw new Error('Analysis artifact exceeds safe BSON size limit');
  }
}

export async function saveArtifact(run, stage, result, payload, verify, engineJobId) {
  const key = { userId: run.userId, videoId: run.videoId, analysisRunId: run._id };
  let model, index, rows;
  let runMetadata = null;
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
    case 'vision': {
      const visionData = {
        requestedFrames: result.requestedFrames ?? result.labels.length,
        labeledFrames: result.labels.length,
        failedFrames: result.failedFrames ?? [],
        promptVersion: result.promptVersion,
        videoHash: result.videoHash,
        labels: result.labels,
        ...(result.providerUsed ? { providerUsed: result.providerUsed } : {}),
        ...(result.modelUsed ? { modelUsed: result.modelUsed } : {}),
        ...(result.coverage ? { coverage: result.coverage } : {}),
      };
      checkBson({ _id: run._id, vision: visionData });
      runMetadata = { vision: visionData };
      rows = [];
      break;
    }
    case 'score': {
      if (result.videoId !== String(run.videoId)) throw new Error('Score result has the wrong video ID');
      model = Moment;
      index = 'candidateId';
      const candidateIds = new Set(payload.params.analysis.candidates.map((_, i) =>
        'candidate-' + String(i).padStart(8, '0')));
      rows = result.moments.map(({ eventId, visionConfidence, finalScore, components, candidateId, start, end,
        subScores, reasons, rerankStatus, confidenceLabel, suggestedTitle, suggestedDescription, suggestedHashtags, metadataProvenance }) => {
        checkBounds(start, end, payload.params.analysis.duration, payload.params.words);
        if (!candidateIds.has(candidateId)) throw new Error('Score result has an unknown candidate ID');
        return {
          candidateId, start, end, subScores, reasons, rerankStatus, category: eventId,
          origin: 'ai', state: 'suggested', confidence: visionConfidence, score: finalScore, signals: components,
          ...(confidenceLabel ? { confidenceLabel } : {}),
          ...(metadataProvenance ? { metadataProvenance } : {}),
          ...(suggestedTitle ? { suggestedTitle } : {}),
          ...(suggestedDescription ? { suggestedDescription } : {}),
          ...(Array.isArray(suggestedHashtags) ? { suggestedHashtags } : {}),
        };
      });
      if (result.rerankSummary) {
        runMetadata = { rerank: { ...result.rerankSummary, promptVersion: result.promptVersion } };
      }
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
    ] } } }, { $set: { 'stages.$[stage].artifactJobId': engineJobId, ...(runMetadata ?? {}) } },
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
