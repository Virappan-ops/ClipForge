import { z } from 'zod';
import { BrandKit } from '../../models/brand.js';
import { Edit, Short } from '../../models/shorts.js';
import { inspectRenderStates } from '../../jobs/renderQueue.js';
import { HttpError } from '../../utils/httpError.js';
import { captionCues } from '../../../../shared/edl/captions.mjs';
import { compileClipTiming } from '../../../../shared/edl/timing.mjs';
import { IDENTITY_TRANSFORM, TRANSFORM_BOUNDS } from '../../../../shared/edl/keyframes.mjs';
import { validWatermark } from '../brand/brand.service.js';
import { captionTranscript, verifyEditCaptions } from '../edits/editCaptions.js';
import { startExport } from '../edits/edits.render.js';
import { saveOwnedEdit } from '../edits/edits.service.js';
import layouts from './layouts.json' with { type: 'json' };
import { publicShort, transition } from './shorts.service.js';

const objectId = z.string().regex(/^[a-f0-9]{24}$/);

export const customizeInputSchema = z.strictObject({
  expectedRevision: z.number().int().positive().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(5000).optional(),
  hashtags: z.array(z.string().trim().min(1).max(60)).max(15).optional(),
  start: z.number().nonnegative().optional(),
  end: z.number().positive().optional(),
  layout: z.enum(['gameplay_full', 'blur_fill']).optional(),
  framing: z.strictObject({
    x: z.number().min(-1080).max(1080).optional(),
    y: z.number().min(-1920).max(1920).optional(),
    scale: z.number().min(0.5).max(3).optional(),
  }).optional(),
  captions: z.strictObject({
    enabled: z.boolean(),
    presetId: z.enum(['classic-v1', 'bold-v1']).default('classic-v1'),
    offset: z.number().min(-3600).max(3600).default(0),
    wordOverrides: z.array(z.strictObject({
      key: z.string().min(1).max(64),
      w: z.string().min(1).max(200),
      s: z.number().nonnegative(),
      e: z.number().positive(),
      c: z.number().min(0).max(1).default(1),
    })).max(500).optional(),
  }).optional(),
  brandKitId: objectId.nullable().optional(),
  applyBrandTemplate: z.boolean().optional(),
  applyWatermark: z.boolean().optional(),
  render: z.boolean().optional(),
});

export const batchActionInputSchema = z.strictObject({
  shortIds: z.array(objectId).min(1).max(20).refine((ids) => new Set(ids).size === ids.length, 'Duplicate Short IDs'),
  action: z.enum(['render', 'retry', 'apply_brand_kit']),
  brandKitId: objectId.nullable().optional(),
  applyBrandTemplate: z.boolean().default(false),
  applyWatermark: z.boolean().default(true),
});

function formatSrtTimestamp(sec) {
  const safe = Math.max(0, Number(sec) || 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function formatCuesAsSrt(cues = []) {
  if (!Array.isArray(cues) || cues.length === 0) return '';
  return cues
    .map((cue, index) => {
      const start = formatSrtTimestamp(cue.s / 100);
      const end = formatSrtTimestamp(cue.e / 100);
      const text = (cue.words || []).map((w) => w.w.trim()).filter(Boolean).join(' ');
      return `${index + 1}\n${start} --> ${end}\n${text}\n`;
    })
    .join('\n');
}

function normalizeHashtags(tags) {
  if (!Array.isArray(tags)) return undefined;
  return [...new Set(tags.map((t) => String(t).replace(/^#+/, '').trim()).filter(Boolean))].slice(0, 15);
}

export async function getShortCaptions(userId, shortId) {
  const short = await Short.findOne({ userId, _id: shortId }).lean();
  if (!short) throw new HttpError(404, 'NOT_FOUND', 'Short not found');
  if (['deleting', 'deleted'].includes(short.status)) throw new HttpError(409, 'EDIT_LOCKED', 'This Short is being deleted');
  const edit = short.editId ? await Edit.findOne({ userId, _id: short.editId, shortId: short._id }).lean() : null;
  const edl = edit?.edl ?? null;

  let transcript;
  try {
    if (edl?.captions) await verifyEditCaptions(userId, short.videoId, edl);
    transcript = await captionTranscript(userId, short.videoId, edl?.captions?.source);
  } catch (error) {
    return {
      available: false,
      reason: error?.message || 'No speech transcript is available for this video.',
      captions: edl?.captions ?? null,
      words: [],
      cues: [],
    };
  }

  const primaryAsset = edl?.assets?.find((a) => a.kind === 'video' && a.path === `video:${short.videoId}`);
  const videoTrack = edl?.tracks?.find((t) => t.type === 'video');
  const clips = (videoTrack?.items ?? []).filter((c) => !primaryAsset || c.assetId === primaryAsset.id);
  const minIn = clips.length ? Math.min(...clips.map((c) => c.in)) : (short.sourceStart ?? 0);
  const maxOut = clips.length ? Math.max(...clips.map((c) => c.out)) : (short.sourceEnd ?? short.duration ?? 59);
  const overrides = new Map((edl?.captions?.wordOverrides ?? []).map((w) => [w.key, w]));

  const wordsInClip = transcript.words
    .filter((w) => w.e >= Math.max(0, minIn - 0.5) && w.s <= maxOut + 0.5)
    .slice(0, 1000)
    .map((w) => overrides.get(w.key) ?? w);

  const previewEdl = edl
    ? {
      ...edl,
      captions: edl.captions?.source
        ? { ...edl.captions, enabled: true }
        : {
          enabled: true,
          presetId: 'classic-v1',
          source: transcript.source,
          transcriptDigest: transcript.transcriptDigest,
          offset: 0,
          wordOverrides: [],
        },
    }
    : null;

  const cues = previewEdl ? captionCues(previewEdl, transcript.words, { primaryVideoId: short.videoId }) : [];

  return {
    available: true,
    source: transcript.source,
    transcriptDigest: transcript.transcriptDigest,
    captions: edl?.captions ?? null,
    words: wordsInClip,
    cues: cues.map((cue) => ({
      startSec: cue.s / 100,
      endSec: cue.e / 100,
      text: cue.words.map((w) => w.w).join(' '),
    })),
  };
}

export async function getShortCaptionsSrt(userId, shortId) {
  const short = await Short.findOne({ userId, _id: shortId }).lean();
  if (!short || !short.editId) throw new HttpError(404, 'NOT_FOUND', 'Short not found');
  const edit = await Edit.findOne({ userId, _id: short.editId, shortId: short._id }).lean();
  if (!edit?.edl) throw new HttpError(404, 'NOT_FOUND', 'Edit timeline not found');
  if (edit.edl.captions) await verifyEditCaptions(userId, short.videoId, edit.edl);
  const transcript = await captionTranscript(userId, short.videoId, edit.edl.captions?.source);
  const effectiveEdl = {
    ...edit.edl,
    captions: {
      enabled: true,
      presetId: edit.edl.captions?.presetId || 'classic-v1',
      source: transcript.source,
      transcriptDigest: transcript.transcriptDigest,
      offset: edit.edl.captions?.offset ?? 0,
      wordOverrides: edit.edl.captions?.wordOverrides ?? [],
    },
  };
  const cues = captionCues(effectiveEdl, transcript.words, { primaryVideoId: short.videoId });
  const srt = formatCuesAsSrt(cues);
  if (!srt.trim()) {
    throw new HttpError(422, 'CAPTION_TRANSCRIPT_UNAVAILABLE', 'No spoken words fall within this Short clip range');
  }
  return srt;
}

export async function customizeShort(userId, shortId, input) {
  const short = await Short.findOne({ userId, _id: shortId }).lean();
  if (!short) throw new HttpError(404, 'NOT_FOUND', 'Short not found');
  if (['deleting', 'deleted'].includes(short.status)) throw new HttpError(409, 'EDIT_LOCKED', 'This Short is being deleted');

  const touchesTimeline = input.start !== undefined
    || input.end !== undefined
    || input.layout !== undefined
    || input.framing !== undefined
    || input.captions !== undefined
    || input.brandKitId !== undefined
    || input.applyBrandTemplate !== undefined
    || input.applyWatermark !== undefined
    || input.render === true;

  const metaPatch = {
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.hashtags !== undefined ? { hashtags: normalizeHashtags(input.hashtags) } : {}),
  };

  const editedFields = Object.keys(metaPatch).filter(field => JSON.stringify(metaPatch[field]) !== JSON.stringify(short[field]));
  if (editedFields.length) metaPatch.metadataProvenance = {
    ...(short.metadataProvenance ?? {}),
    ...Object.fromEntries(editedFields.map(field => [field, { source: 'user', provider: null, model: null,
      requestedProvider: null, requestedModel: null, requestedSucceeded: false }])),
  };

  if (short.status !== 'draft') {
    if (touchesTimeline) {
      throw new HttpError(
        409,
        'EDIT_LOCKED',
        'Completed or rendering Shorts are immutable. Create a new variant draft to change timing, captions, layout, framing or branding.',
      );
    }
    if (!input.expectedUpdatedAt || +new Date(input.expectedUpdatedAt) !== +short.updatedAt) throw new HttpError(409, 'REVISION_CHANGED', 'Short metadata changed. Reload before saving.');
    const updatedMetaOnly = Object.keys(metaPatch).length
      ? await Short.findOneAndUpdate({ userId, _id: short._id, updatedAt: short.updatedAt, status: short.status }, { $set: metaPatch }, { returnDocument: 'after' }).lean()
      : short;
    if (!updatedMetaOnly) throw new HttpError(409, 'REVISION_CHANGED', 'Short metadata changed. Reload before saving.');
    const states = await inspectRenderStates(userId, [updatedMetaOnly]);
    return {
      short: publicShort(updatedMetaOnly, states.get(String(updatedMetaOnly._id))),
      renderStarted: false,
    };
  }

  if (!short.editId) throw new HttpError(409, 'SHORT_UNAVAILABLE', 'Short draft timeline is missing');
  const edit = await Edit.findOne({ userId, _id: short.editId, shortId: short._id }).lean();
  if (!edit?.edl) throw new HttpError(409, 'SHORT_UNAVAILABLE', 'Short edit timeline unavailable');
  if (input.expectedRevision !== edit.version) throw new HttpError(409, 'REVISION_CHANGED', 'Draft changed. Reload before saving; your input has not been applied.');

  const nextEdl = structuredClone(edit.edl);
  const videoTrack = nextEdl.tracks?.find((t) => t.type === 'video');
  const primaryClip = videoTrack?.items?.[0];
  const primaryAsset = nextEdl.assets?.find((a) => a.id === primaryClip?.assetId);

  if (input.start !== undefined || input.end !== undefined) {
    if (!primaryClip || !primaryAsset) {
      throw new HttpError(400, 'INVALID_RANGE', 'Primary clip missing');
    }
    if ((videoTrack.items?.length ?? 0) > 1) {
      throw new HttpError(409, 'MULTI_CLIP_TIMELINE', 'This Short contains multiple video segments; use the legacy editor to adjust segment timings.');
    }
    const nextIn = input.start ?? primaryClip.in;
    const nextOut = input.end ?? primaryClip.out;
    if (!Number.isFinite(nextIn) || !Number.isFinite(nextOut) || nextIn < 0 || nextOut <= nextIn || nextOut > primaryAsset.duration) {
      throw new HttpError(400, 'INVALID_RANGE', 'Clip start and end must stay within the source video duration');
    }
    primaryClip.in = nextIn;
    primaryClip.out = nextOut;
    primaryClip.duration = compileClipTiming(primaryClip).duration;
    if (primaryClip.duration < 1 || primaryClip.duration > 59) {
      throw new HttpError(400, 'INVALID_RANGE', 'Short duration must stay between 1s and 59s');
    }
    nextEdl.duration = primaryClip.start + primaryClip.duration;
  }

  if (input.layout !== undefined) {
    nextEdl.layout = {
      preset: input.layout,
      regions: layouts[input.layout],
    };
  }

  if (input.framing !== undefined && primaryClip) {
    const prev = primaryClip.transform ?? { ...IDENTITY_TRANSFORM };
    const clampVal = (v, [min, max]) => Math.min(max, Math.max(min, v));
    primaryClip.transform = {
      ...IDENTITY_TRANSFORM,
      ...prev,
      ...(input.framing.x !== undefined ? { x: clampVal(input.framing.x, TRANSFORM_BOUNDS.x) } : {}),
      ...(input.framing.y !== undefined ? { y: clampVal(input.framing.y, TRANSFORM_BOUNDS.y) } : {}),
      ...(input.framing.scale !== undefined ? { scale: clampVal(input.framing.scale, TRANSFORM_BOUNDS.scale) } : {}),
    };
  }

  let nextCaptionStatus = short.captionStatus;
  if (input.captions !== undefined) {
    if (!input.captions.enabled) {
      nextEdl.captions = null;
      nextCaptionStatus = 'disabled';
    } else {
      if (nextEdl.captions) await verifyEditCaptions(userId, short.videoId, nextEdl);
      const transcript = await captionTranscript(userId, short.videoId, nextEdl.captions?.source);
      const validKeys = new Set(transcript.words.map((w) => w.key));
      const cleanOverrides = (input.captions.wordOverrides ?? [])
        .filter((ov) => validKeys.has(ov.key) && ov.e > ov.s)
        .map(({ key, w, s, e }) => ({ key, w, s, e }));
      nextEdl.captions = {
        enabled: true,
        presetId: input.captions.presetId,
        source: transcript.source,
        transcriptDigest: transcript.transcriptDigest,
        offset: input.captions.offset ?? 0,
        wordOverrides: cleanOverrides,
      };
      nextCaptionStatus = 'available';
    }
  }

  let resolvedBrandKitId = short.brandKitId ?? null;
  if (input.brandKitId !== undefined || input.applyBrandTemplate !== undefined || input.applyWatermark !== undefined) {
    const targetKitId = input.brandKitId !== undefined
      ? input.brandKitId
      : (short.brandKitId ? String(short.brandKitId) : (nextEdl.watermarkKitId || nextEdl.brandKitId || null));

    if (!targetKitId) {
      delete nextEdl.watermarkKitId;
      delete nextEdl.brandKitId;
      resolvedBrandKitId = null;
    } else {
      const kit = await BrandKit.findOne({ userId, _id: targetKitId })
        .select('name hasLogo watermark template +logoPng');
      if (!kit) throw new HttpError(404, 'NOT_FOUND', 'Selected brand kit unavailable');
      const wantWatermark = input.applyWatermark ?? true;
      const wantTemplate = input.applyBrandTemplate ?? false;
      const hasValidWm = Boolean(kit.hasLogo && kit.logoPng?.length <= 512 * 1024 && validWatermark(kit.watermark));
      if (wantWatermark && !hasValidWm && !wantTemplate) {
        throw new HttpError(422, 'INVALID_WATERMARK', 'Selected brand kit has no valid PNG logo for watermarking');
      }
      if (wantWatermark && hasValidWm) nextEdl.watermarkKitId = String(kit._id);
      else delete nextEdl.watermarkKitId;
      if (wantTemplate && kit.template) nextEdl.brandKitId = String(kit._id);
      else delete nextEdl.brandKitId;
      resolvedBrandKitId = kit._id;
    }
  }

  const patch = {
    ...metaPatch,
    layout: nextEdl.layout?.preset || short.layout,
    ...(primaryClip ? { sourceStart: primaryClip.in, sourceEnd: primaryClip.out, duration: nextEdl.duration } : {}),
    ...(nextCaptionStatus ? { captionStatus: nextCaptionStatus } : {}),
    brandKitId: resolvedBrandKitId || null,
  };
  // The durable editSave claim carries metadata through crash recovery. Its token-matched
  // release commits the Short fields and editRevision in the same database write.
  const saved = await saveOwnedEdit(userId, short.editId, input.expectedRevision, nextEdl, patch);
  const activeVersion = saved.version;
  const savedEdl = saved.edl;

  let renderStarted = false;
  if (input.render === true) {
    await startExport(userId, short.editId, activeVersion);
    renderStarted = true;
  }

  const finalRow = await Short.findOne({ userId, _id: short._id }).lean();
  const states = await inspectRenderStates(userId, [finalRow]);
  return {
    short: publicShort(finalRow, states.get(String(finalRow._id))),
    edl: savedEdl,
    version: activeVersion,
    renderStarted,
  };
}

export async function batchShortsAction(userId, input) {
  const rows = await Short.find({
    userId,
    _id: { $in: input.shortIds },
    renderKind: { $ne: 'brand' },
  }).lean();
  const byId = new Map(rows.map((r) => [String(r._id), r]));
  const results = [];

  for (const id of input.shortIds) {
    const row = byId.get(id);
    if (!row) {
      results.push({ shortId: id, ok: false, status: null, error: 'Short not found' });
      continue;
    }
    try {
      if (input.action === 'render') {
        if (row.status !== 'draft') {
          results.push({ shortId: id, ok: false, status: row.status, error: `Cannot render from ${row.status}` });
          continue;
        }
        if (row.editId && Number.isSafeInteger(row.editRevision)) {
          const started = await startExport(userId, row.editId, row.editRevision);
          results.push({ shortId: id, ok: true, status: started.status, error: null });
        } else {
          const moved = await transition(userId, row._id, 'approve', row.delivery);
          results.push({ shortId: id, ok: true, status: moved.status, error: null });
        }
      } else if (input.action === 'retry') {
        if (row.status === 'approved' && (row.attempt ?? 0) > 3) {
          const retried = await transition(userId, row._id, 'retry', row.delivery);
          results.push({ shortId: id, ok: true, status: retried.status, error: null });
        } else if (row.status === 'draft' && row.editId && Number.isSafeInteger(row.editRevision)) {
          const started = await startExport(userId, row.editId, row.editRevision);
          results.push({ shortId: id, ok: true, status: started.status, error: null });
        } else {
          results.push({ shortId: id, ok: false, status: row.status, error: 'Short is not in retryable failure state' });
          continue;
        }
      } else if (input.action === 'apply_brand_kit') {
        if (row.status !== 'draft') {
          results.push({
            shortId: id,
            ok: false,
            status: row.status,
            error: 'Exported Short is locked; create a variant to apply a Brand Kit.',
          });
          continue;
        }
        const res = await customizeShort(userId, row._id, {
          expectedRevision: row.editRevision,
          brandKitId: input.brandKitId ?? null,
          applyBrandTemplate: input.applyBrandTemplate,
          applyWatermark: input.applyWatermark,
        });
        results.push({ shortId: id, ok: true, status: res.short.status, error: null });
      }
    } catch (error) {
      results.push({ shortId: id, ok: false, status: row.status, error: error?.message || 'Action failed' });
    }
  }
  return { results };
}
