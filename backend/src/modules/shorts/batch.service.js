import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { AnalysisRun, Moment } from '../../models/media.js';
import { BrandKit } from '../../models/brand.js';
import { Edit, GenerationBatch, Short, assertShortIndexReady } from '../../models/shorts.js';
import { inspectRenderStates } from '../../jobs/renderQueue.js';
import { HttpError } from '../../utils/httpError.js';
import { artifactScope, availableVideo, editMoment } from '../analysis/analysis.service.js';
import { validWatermark } from '../brand/brand.service.js';
import { captionTranscript } from '../edits/editCaptions.js';
import { startExport } from '../edits/edits.render.js';
import { saveOwnedEdit } from '../edits/edits.service.js';
import layouts from './layouts.json' with { type: 'json' };
import { createShort, transition } from './shorts.service.js';

const CATEGORY_LABELS = Object.freeze({
  police_chase: 'Police Chase',
  police_escape: 'Police Escape',
  car_crash: 'Car Crash',
  shootout: 'Shootout',
  explosion: 'Explosion',
  stunt_drift: 'Stunt & Drift',
  supercar_showcase: 'Supercar Showcase',
  funny_npc: 'Funny NPC Moment',
  unexpected_incident: 'Unexpected Moment',
  story_dialogue: 'Story Dialogue',
  emotional_scene: 'Emotional Scene',
  cinematic_environment: 'Cinematic Highlight',
  streamer_reaction: 'Creator Reaction',
  discovery_easter_egg: 'Discovery & Easter Egg',
  none: 'Highlight',
});

export function defaultShortMetadata(video, moment) {
  const cat = CATEGORY_LABELS[moment?.category] || 'Highlight';
  const baseTitle = String(video?.title || 'Clip').trim();
  const title = moment?.suggestedTitle
    ? String(moment.suggestedTitle).slice(0, 100)
    : moment?.category && moment.category !== 'none'
      ? `${cat} — ${baseTitle}`.slice(0, 100)
      : `${baseTitle} (${Math.round(moment.start)}s–${Math.round(moment.end)}s)`.slice(0, 100);
  const reasons = Array.isArray(moment?.reasons) ? moment.reasons.filter(Boolean).slice(0, 3) : [];
  const description = moment?.suggestedDescription
    ? String(moment.suggestedDescription).slice(0, 500)
    : reasons.length
      ? `${reasons.join(' · ')}\n\nClipped with ClipForge AI.`
      : `${baseTitle} highlight (${Math.round(moment.end - moment.start)}s).`;
  const hasSuggestedTags = Array.isArray(moment?.suggestedHashtags) && moment.suggestedHashtags.length > 0;
  const tagSet = new Set(hasSuggestedTags ? [] : ['shorts']);
  if (Array.isArray(moment?.suggestedHashtags)) {
    for (const tag of moment.suggestedHashtags) {
      const clean = String(tag).replace(/[^a-z0-9]/gi, '').toLowerCase();
      if (clean) tagSet.add(clean);
    }
  }
  if (!hasSuggestedTags && video?.game) tagSet.add(String(video.game).replace(/[^a-z0-9]/gi, '').toLowerCase());
  if (!hasSuggestedTags && moment?.category && moment.category !== 'none') {
    tagSet.add(String(moment.category).replace(/[^a-z0-9]/gi, '').toLowerCase());
  }
  const hashtags = [...tagSet].filter(Boolean).slice(0, 8);
  const metadataProvenance = Object.fromEntries(['title', 'description', 'hashtags'].map((field) => {
    const key = 'suggested' + field[0].toUpperCase() + field.slice(1);
    return [field, moment?.metadataProvenance?.[field] ?? {
      source: moment?.[key]?.length ? 'unknown' : 'deterministic', provider: null, model: null,
      requestedProvider: null, requestedModel: null, requestedSucceeded: false,
    }];
  }));
  return { title, description, hashtags, metadataProvenance };
}

function summarizeCounts(items) {
  let accepted = 0;
  let reused = 0;
  let skipped = 0;
  let failed = 0;
  let ready = 0;
  let active = 0;
  let queued = 0;
  let rendering = 0;
  for (const item of items) {
    if (item.state === 'accepted') accepted += 1;
    else if (item.state === 'reused') reused += 1;
    else if (item.state === 'skipped') skipped += 1;
    const isItemFailed = item.state === 'failed' || item.stage === 'failed' || item.status === 'failed';
    if (isItemFailed) failed += 1;
    if (item.status === 'ready') ready += 1;
    else if (!isItemFailed && ['approved', 'rendering', 'cancelling'].includes(item.status)) {
      active += 1;
      if (item.stage === 'rendering') rendering += 1;
      else queued += 1;
    }
  }
  return { total: items.length, accepted, reused, skipped, failed, ready, active, queued, rendering };
}

export async function publicBatch(userId, batchDoc) {
  const batch = batchDoc?.toObject?.() ?? batchDoc;
  if (!batch) return null;
  const shortIds = batch.items.map((item) => item.shortId).filter(Boolean);
  const rows = shortIds.length
    ? await Short.find({ userId, _id: { $in: shortIds } }).lean()
    : [];
  const rowMap = new Map(rows.map((r) => [String(r._id), r]));
  const states = rows.length ? await inspectRenderStates(userId, rows) : new Map();

  const items = batch.items.map((item) => {
    const shortRow = item.shortId ? rowMap.get(String(item.shortId)) : null;
    const renderMeta = shortRow ? states.get(String(shortRow._id)) : null;
    const workerFailed = Boolean(shortRow && shortRow.status === 'approved' && (shortRow.attempt ?? 1) > 3);
    const itemFailed = item.state === 'failed' || renderMeta?.stage === 'failed' || shortRow?.status === 'failed';
    return {
      momentId: String(item.momentId),
      shortId: item.shortId ? String(item.shortId) : null,
      editId: item.editId ? String(item.editId) : null,
      state: item.state,
      status: shortRow?.status ?? item.status ?? null,
      stage: renderMeta?.stage ?? null,
      stageLabel: renderMeta?.stageLabel ?? null,
      percent: renderMeta ? renderMeta.percent : (shortRow?.renderPercent ?? null),
      title: shortRow?.title ?? item.title ?? null,
      duration: shortRow?.duration ?? item.duration ?? null,
      captionNote: item.captionNote ?? null,
      error: (itemFailed && (shortRow?.renderError || item.error)) || null,
      code: item.code ?? null,
      canRetry: Boolean(itemFailed && (!shortRow || shortRow.status === 'draft' || workerFailed)),
    };
  });

  const summary = summarizeCounts(items);
  return {
    id: String(batch._id),
    videoId: String(batch.videoId),
    analysisRunId: String(batch.analysisRunId),
    idempotencyKey: batch.idempotencyKey,
    status: batch.status,
    recoveryRequired: batch.status === 'running' && Date.now() - new Date(batch.updatedAt).getTime() > 30_000,
    recoveryNote: batch.status === 'running' ? 'If interrupted, an operator must stop all API executors and run guarded offline recovery. Time alone does not permit takeover.' : null,
    preferences: batch.preferences ?? {},
    captionNote: batch.captionNote ?? null,
    summary,
    canRetryFailed: items.some((item) => item.canRetry),
    items,
    createdAt: batch.createdAt,
    updatedAt: batch.updatedAt,
  };
}

export async function getBatchStatus(userId, batchId) {
  const batch = await GenerationBatch.findOne({ _id: batchId, userId }).lean();
  if (!batch) throw new HttpError(404, 'NOT_FOUND', 'Generation batch not found');
  return publicBatch(userId, batch);
}

export async function listRunBatches(userId, runId) {
  const run = await AnalysisRun.findOne({ _id: runId, userId }).select('_id').lean();
  if (!run) throw new HttpError(404, 'NOT_FOUND', 'Analysis run not found');
  const rows = await GenerationBatch.find({ userId, analysisRunId: run._id })
    .sort({ createdAt: -1 })
    .limit(10)
    .lean();
  return Promise.all(rows.map((row) => publicBatch(userId, row)));
}

export async function generateShortsBatch(userId, runId, input, operationToken) {
  await assertShortIndexReady();
  const run = await AnalysisRun.findOne({ _id: runId, userId }).lean();
  if (!run) throw new HttpError(404, 'NOT_FOUND', 'Analysis run not found');
  if (!run.stages?.some((s) => s.name === 'score' && s.status === 'completed')) {
    throw new HttpError(409, 'ANALYSIS_INCOMPLETE', 'Wait for highlight scoring to complete before generating Shorts');
  }
  const video = await availableVideo({ userId, videoId: run.videoId });

  const preferences = {
    layout: input.preferences?.layout ?? 'gameplay_full',
    autoCaptions: input.preferences?.autoCaptions ?? true,
    captionPresetId: input.preferences?.captionPresetId ?? 'classic-v1',
    brandKitId: input.preferences?.brandKitId ?? null,
    applyBrandTemplate: input.preferences?.applyBrandTemplate ?? false,
    applyWatermark: input.preferences?.applyWatermark ?? true,
    autoRender: input.preferences?.autoRender ?? true,
  };

  let kit = null;
  if (preferences.brandKitId) {
    kit = await BrandKit.findOne({ userId, _id: preferences.brandKitId })
      .select('name hasLogo watermark template +logoPng');
    if (!kit) throw new HttpError(404, 'NOT_FOUND', 'Selected brand kit unavailable');
  }
  const useWatermark = Boolean(
    kit && preferences.applyWatermark && kit.hasLogo && kit.logoPng?.length <= 512 * 1024 && validWatermark(kit.watermark),
  );
  const useBrandTemplate = Boolean(kit && preferences.applyBrandTemplate && kit.template);

  let transcript = null;
  let captionNote = null;
  if (preferences.autoCaptions) {
    try {
      const sourceRunId = String(artifactScope(run, 'transcribe').analysisRunId);
      transcript = await captionTranscript(userId, run.videoId, sourceRunId);
    } catch (error) {
      captionNote = error?.message || 'Speech transcript unavailable for auto-captions';
    }
  }

  const momentDocs = await Moment.find({
    userId,
    videoId: run.videoId,
    analysisRunId: run._id,
    _id: { $in: input.momentIds },
  }).lean();
  const momentMap = new Map(momentDocs.map((m) => [String(m._id), m]));
  for (const mId of input.momentIds) {
    if (!momentMap.has(mId)) {
      throw new HttpError(404, 'NOT_FOUND', 'One or more selected highlights were not found for this analysis run');
    }
  }

  const filter = { userId, analysisRunId: run._id, idempotencyKey: input.idempotencyKey };
  const executorToken = randomUUID();
  let batch;
  let created = false;
  try {
    batch = await GenerationBatch.create({
      ...filter,
      videoId: run.videoId,
      status: 'running',
      executorToken,
      executorAccountToken: operationToken,
      preferences,
      captionNote,
      items: input.momentIds.map((momentId) => ({ momentId, state: 'pending' })),
    });
    created = true;
  } catch (error) {
    if (error?.code !== 11000) throw error;
    const existing = await GenerationBatch.findOne(filter).lean();
    if (!existing) throw error;
    if (!isDeepStrictEqual(existing.items.map(item => String(item.momentId)), input.momentIds)
      || !isDeepStrictEqual(existing.preferences, preferences)) {
      throw new HttpError(409, 'BATCH_REQUEST_CHANGED', 'Use the original highlights and preferences when retrying this batch');
    }
    if (existing.recovery?.pending) throw new HttpError(409, 'BATCH_RECOVERY_REQUIRED', 'Offline recovery must finish before retrying');
    const isStaleRunning = existing.status === 'running'
      && existing.updatedAt
      && (Date.now() - new Date(existing.updatedAt).getTime() > 30_000);
    // Elapsed time does not prove the original handler stopped. Never transfer its writes.
    if (isStaleRunning) {
      throw new HttpError(409, 'BATCH_RECOVERY_REQUIRED', 'Batch execution is unresolved; verify the original executor has stopped before recovery');
    }
    if (existing.status === 'completed' || (existing.status === 'running' && !isStaleRunning)) {
      return { batch: await publicBatch(userId, existing), created: false };
    }
    const claimed = await GenerationBatch.findOneAndUpdate(
      { _id: existing._id, userId, status: existing.status, executorToken: existing.executorToken ?? null, 'recovery.pending': { $ne: true } },
      { $set: { status: 'running', executorToken, executorAccountToken: operationToken } },
      { returnDocument: 'after' },
    );
    if (!claimed) {
      const latest = await GenerationBatch.findOne(filter).lean();
      return { batch: await publicBatch(userId, latest ?? existing), created: false };
    }
    batch = claimed;
  }

  const held = { _id: batch._id, userId, status: 'running', executorToken };
  const verifyExecutor = async () => {
    if (!await GenerationBatch.exists(held)) throw new HttpError(409, 'BATCH_EXECUTOR_CHANGED', 'Batch executor no longer owns this operation');
  };
  const overrideMap = new Map((input.overrides ?? []).map((entry) => [entry.momentId, entry]));
  const existingItemMap = new Map((batch.items ?? []).map((item) => [String(item.momentId), item]));
  const nextItems = [];

  for (const momentId of input.momentIds) {
    await verifyExecutor();
    const previousItem = existingItemMap.get(momentId);
    if (previousItem && ['accepted', 'reused'].includes(previousItem.state) && previousItem.shortId) {
      nextItems.push(previousItem.toObject?.() ?? previousItem);
      continue;
    }

    let moment = momentMap.get(momentId);
    const override = overrideMap.get(momentId);
    let createdOrFoundShort = null;

    try {
      if (override && (override.start !== undefined || override.end !== undefined)) {
        moment = await editMoment(userId, moment, {
          ...(override.start !== undefined ? { start: override.start } : {}),
          ...(override.end !== undefined ? { end: override.end } : {}),
          state: 'confirmed',
        });
      } else if (moment.state !== 'confirmed') {
        moment = await Moment.findOneAndUpdate(
          { _id: moment._id, userId, analysisRunId: run._id },
          { $set: { state: 'confirmed' } },
          { returnDocument: 'after' },
        ).lean();
      }
      if (!moment) throw new HttpError(404, 'NOT_FOUND', 'Highlight unavailable');

      await verifyExecutor();
      createdOrFoundShort = await createShort(userId, moment, preferences.layout);
      const short = createdOrFoundShort;

      const previousOwner = short.generationBatchId;
      const previousExecutor = short.generationExecutorToken ?? null;
      const otherOwner = previousOwner && String(previousOwner) !== String(batch._id);
      const previousBatch = otherOwner
        ? await GenerationBatch.findOne({ _id: previousOwner, userId }).select('status recovery').lean()
        : null;
      // Missing/uncertain owners and ALL running batches require guarded recovery.
      const canAdoptDraft = otherOwner && previousBatch
        && ['completed', 'partial', 'failed'].includes(previousBatch.status)
        && !previousBatch.recovery?.pending;
      const ownership = { generationBatchId: batch._id, generationExecutorToken: executorToken };
      const claimable = !otherOwner || canAdoptDraft;
      const claimed = claimable && short.status === 'draft'
        ? await Short.updateOne({ _id: short._id, userId, status: 'draft',
          generationBatchId: previousOwner ?? null, generationExecutorToken: previousExecutor,
          editSave: { $exists: false }, exportStartToken: { $exists: false } },
        { $set: ownership })
        : { matchedCount: 0 };
      if (!claimed.matchedCount) {
        nextItems.push({ momentId: moment._id, shortId: short._id, editId: short.editId,
          state: 'reused', status: short.status, title: short.title, duration: short.duration });
        continue;
      }

      if (short.status !== 'draft') {
        if (!short.generationBatchId || !short.analysisRunId) {
          await Short.updateOne(
            { _id: short._id, userId },
            {
              $set: {
                ...(short.analysisRunId ? {} : { analysisRunId: run._id }),
                ...(short.generationBatchId ? {} : { generationBatchId: batch._id }),
              },
            },
          );
        }
        nextItems.push({
          momentId: moment._id,
          shortId: short._id,
          editId: short.editId ?? null,
          state: 'reused',
          status: short.status,
          title: short.title,
          duration: short.duration,
          captionNote: null,
          error: null,
          code: null,
        });
        continue;
      }

      const edit = await Edit.findOne({ _id: short.editId, shortId: short._id, userId }).lean();
      if (!edit?.edl) throw new HttpError(409, 'SHORT_UNAVAILABLE', 'Short edit timeline unavailable');

      const defaults = defaultShortMetadata(video, moment);
      for (const field of ['title', 'description', 'hashtags']) {
        if (short.metadataProvenance?.[field]?.source === 'user') {
          defaults[field] = short[field];
          defaults.metadataProvenance[field] = short.metadataProvenance[field];
        }
      }
      const title = override?.title ?? defaults.title;
      const description = override?.description ?? defaults.description;
      const hashtags = override?.hashtags ?? defaults.hashtags;

      const nextEdl = structuredClone(edit.edl);
      nextEdl.layout = {
        preset: preferences.layout,
        regions: layouts[preferences.layout],
      };
      nextEdl.captions = preferences.autoCaptions && transcript
        ? {
          enabled: true,
          presetId: preferences.captionPresetId,
          source: transcript.source,
          transcriptDigest: transcript.transcriptDigest,
          offset: 0,
          wordOverrides: [],
        }
        : null;
      if (useWatermark) nextEdl.watermarkKitId = String(kit._id);
      else delete nextEdl.watermarkKitId;
      if (useBrandTemplate) nextEdl.brandKitId = String(kit._id);
      else delete nextEdl.brandKitId;

      let activeVersion = edit.version;
      if (!isDeepStrictEqual(nextEdl, edit.edl)) {
        await verifyExecutor();
        const saved = await saveOwnedEdit(userId, short.editId, edit.version, nextEdl, undefined, ownership);
        activeVersion = saved.version;
      }

      const captionStatus = !preferences.autoCaptions
        ? 'disabled'
        : transcript
          ? 'available'
          : 'unavailable';

      await Short.updateOne(
        { _id: short._id, userId, status: 'draft', ...ownership },
        {
          $set: {
            title,
            description,
            hashtags,
            metadataProvenance: Object.fromEntries(Object.entries(defaults.metadataProvenance).map(([field, provenance]) =>
              [field, override?.[field] !== undefined ? { source: 'user', provider: null, model: null, requestedProvider: null, requestedModel: null, requestedSucceeded: false } : provenance])),
            layout: preferences.layout,
            analysisRunId: run._id,
            generationBatchId: batch._id,
            captionStatus,
            ...(kit ? { brandKitId: kit._id } : {}),
          },
          ...(!kit ? { $unset: { brandKitId: 1 } } : {}),
        },
      );

      let finalStatus = 'draft';
      if (preferences.autoRender !== false) {
        await verifyExecutor();
        const renderState = await startExport(userId, short.editId, activeVersion, ownership);
        finalStatus = renderState.status;
      }

      nextItems.push({
        momentId: moment._id,
        shortId: short._id,
        editId: short.editId,
        state: 'accepted',
        status: finalStatus,
        title,
        duration: short.duration,
        captionNote: preferences.autoCaptions && !transcript ? captionNote : null,
        error: null,
        code: null,
      });
    } catch (itemError) {
      nextItems.push({
        momentId: moment._id,
        shortId: createdOrFoundShort?._id ?? null,
        editId: createdOrFoundShort?.editId ?? null,
        state: 'failed',
        status: createdOrFoundShort?.status ?? null,
        title: createdOrFoundShort?.title ?? null,
        duration: createdOrFoundShort?.duration ?? (moment.end - moment.start),
        captionNote: null,
        error: itemError?.message || 'Failed to generate Short',
        code: itemError?.code || 'GENERATION_FAILED',
      });
    } finally {
      const item = nextItems.at(-1);
      if (item) await GenerationBatch.updateOne({ ...held,
        'items.momentId': momentId }, { $set: { 'items.$': item } });
    }
  }

  const failedCount = nextItems.filter((item) => item.state === 'failed').length;
  const finalBatchStatus = failedCount === 0
    ? 'completed'
    : failedCount === nextItems.length
      ? 'failed'
      : 'partial';

  const savedBatch = await GenerationBatch.findOneAndUpdate(
    held,
    { $set: { items: nextItems, status: finalBatchStatus } },
    { returnDocument: 'after' },
  ).lean();

  if (!savedBatch) throw new HttpError(409, 'BATCH_EXECUTOR_CHANGED', 'Batch executor changed');
  return { batch: await publicBatch(userId, savedBatch), created };
}

export async function retryBatchFailedShorts(userId, runId, batchId, operationToken) {
  const existing = await GenerationBatch.findOne({ _id: batchId, analysisRunId: runId, userId }).lean();
  if (!existing) throw new HttpError(404, 'NOT_FOUND', 'Generation batch not found');
  if (existing.recovery?.pending || (existing.status === 'running' && existing.updatedAt && Date.now() - new Date(existing.updatedAt).getTime() > 30_000)) {
    throw new HttpError(409, 'BATCH_RECOVERY_REQUIRED', 'Offline recovery must finish before retrying this batch');
  }
  if (existing.status === 'running') {
    throw new HttpError(409, 'BATCH_IN_PROGRESS', 'Wait for active batch execution to finish before retrying');
  }

  if (existing.items.some((i) => i.state === 'failed')) {
    await generateShortsBatch(userId, runId, {
      idempotencyKey: existing.idempotencyKey,
      momentIds: existing.items.map((i) => String(i.momentId)),
      preferences: existing.preferences ?? {},
    }, operationToken);
  }

  const latest = await GenerationBatch.findOne({ _id: batchId, userId }).lean();
  const shortIds = (latest?.items ?? []).map((i) => i.shortId).filter(Boolean);
  if (shortIds.length) {
    const shorts = await Short.find({ userId, _id: { $in: shortIds } }).lean();
    for (const s of shorts) {
      if (String(s.generationBatchId) !== String(batchId)) continue;
      if (s.status === 'ready' || s.status === 'rendering') continue;
      if (s.status === 'approved' && (s.attempt ?? 1) > 3) {
        await transition(userId, s._id, 'retry', s.delivery).catch(() => {});
      } else if (s.status === 'draft' && s.editId && Number.isSafeInteger(s.editRevision)) {
        await startExport(userId, s.editId, s.editRevision, { generationBatchId: s.generationBatchId, generationExecutorToken: s.generationExecutorToken }).catch(() => {});
      }
    }
  }
  return publicBatch(userId, await GenerationBatch.findOne({ _id: batchId, userId }).lean());
}
