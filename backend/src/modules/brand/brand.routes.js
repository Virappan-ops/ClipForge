import { Router } from 'express';
import { renderAdmission } from '../../middleware/resourceAdmission.js';
import multer from 'multer';
import { z } from 'zod';
import { BrandKit } from '../../models/brand.js';
import { Video } from '../../models/media.js';
import { Short, assertShortIndexReady } from '../../models/shorts.js';
import { enqueueRenderJob, inspectRenderStates } from '../../jobs/renderQueue.js';
import { withVideoLease } from '../../jobs/videoLease.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { HttpError } from '../../utils/httpError.js';
import { availableVideo } from '../analysis/analysis.service.js';
import { readyShortPath, sourceTimelineForBrand } from '../shorts/shorts.media.js';
import { maxAttempts } from '../shorts/shorts.service.js';
import { brandMissing, brandRenderView, brandSnapshotForKit, kitView, watermarkPositions, watermarkSnapshot } from './brand.service.js';
import { generateThumbnail, logoInputLimit, normalizeLogo } from './brand.media.js';
import templates from './thumbnail-templates.json' with { type:'json' };
import { BRAND_FONTS, FONT_MAP } from '../../../../shared/brandTemplates.mjs';
import { THUMBNAIL_ASPECT_RATIOS, THUMBNAIL_STYLES } from '../../../../shared/thumbnailTemplates.mjs';

import { templateInput } from '../../models/brandTemplate.js';

const id = z.string().regex(/^[a-f0-9]{24}$/);
const hexColor = z.string().regex(/^#[a-f\d]{6}$/i);
const fontId = z.enum(BRAND_FONTS.map(f => f.id));
const kitInput = z.strictObject({
  template:templateInput.optional(),
  name:z.string().trim().min(1).max(80),
  colors:z.array(hexColor).min(1).max(5),
  watermark:z.strictObject({pos:z.enum(watermarkPositions),opacity:z.number().min(0).max(1),scale:z.number().min(.05).max(.25)}),
});
const thumbnailInput = z.strictObject({
  videoId: id,
  kitId: id.optional(),
  seconds: z.number().nonnegative(),
  template: z.enum(Object.keys(templates)),
  title: z.string().min(1).max(160),
  aspectRatio: z.enum(THUMBNAIL_ASPECT_RATIOS.map(r => r.id)).optional(),
  subtitle: z.string().max(120).optional(),
  headlineFont: fontId.optional(),
  headlineSize: z.int().min(28).max(110).optional(),
  headlineWeight: z.int().min(100).max(900).optional(),
  textColor: hexColor.optional(),
  accentColor: hexColor.optional(),
  textAlign: z.enum(['left', 'center', 'right']).optional(),
  textPosition: z.enum(['top', 'center', 'bottom']).optional(),
  outline: z.boolean().optional(),
  shadow: z.boolean().optional(),
  overlayOpacity: z.int().min(0).max(100).optional(),
  cropX: z.number().min(0).max(100).optional(),
  cropY: z.number().min(0).max(100).optional(),
  useWatermark: z.boolean().optional(),
}).refine(value => !value.headlineFont || value.headlineWeight === undefined ||
  FONT_MAP[value.headlineFont]?.weights.includes(value.headlineWeight), {
  message: 'Unsupported headline weight for selected font',
});
const renderCreateInput = z.strictObject({
  videoId: id,
  kitId: id,
});
function parse(schema,body) {
  const input = schema.safeParse(body);
  if (!input.success) throw new HttpError(400,'INVALID_INPUT','Invalid Brand Studio input');
  return input.data;
}

const upload = multer({ storage:multer.memoryStorage(), limits:{fileSize:logoInputLimit+1,files:1,fields:0} }).single('logo');
const active = new Set();
async function mediaTask(req,res,task) {
  const owner = String(req.user._id);
  if (active.size >= 2 || active.has(owner)) throw new HttpError(429,'BRAND_MEDIA_BUSY','Wait for the previous media request');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once('close',cancel);
  active.add(owner);
  try {
    controller.signal.throwIfAborted();
    return await task(controller.signal);
  } finally {
    active.delete(owner);
    res.off('close',cancel);
  }
}

export const brandRouter = Router();
brandRouter.use(requireAuth, (_req,res,next) => { res.set('Cache-Control','private, no-store'); next(); });
const kitScope = req => ({ userId:req.user._id,_id:req.params.id });
brandRouter.get('/kits',async (req,res) => {
  const kits = await BrandKit.find({userId:req.user._id}).sort({name:1});
  res.json({kits:kits.map(kitView)});
});
brandRouter.post('/kits',async (req,res) => {
  const kit = await BrandKit.create({ ...parse(kitInput,req.body), userId:req.user._id });
  res.status(201).json({kit:kitView(kit)});
});
brandRouter.get('/kits/:id',requireOwned(BrandKit),(_req,res) => {
  res.json({kit:kitView(res.locals.resource)});
});
brandRouter.patch('/kits/:id',requireOwned(BrandKit),async (req,res) => {
  const kit = await BrandKit.findOneAndUpdate(kitScope(req),{$set:parse(kitInput,req.body)},{returnDocument:'after'});
  if (!kit) throw brandMissing();
  res.json({kit:kitView(kit)});
});
brandRouter.delete('/kits/:id',requireOwned(BrandKit),async (req,res) => {
  if (!(await BrandKit.deleteOne(kitScope(req))).deletedCount) throw brandMissing();
  res.sendStatus(204);
});
brandRouter.put('/kits/:id/logo',requireOwned(BrandKit),async (req,res) => {
  await mediaTask(req,res,async signal => {
    await new Promise((resolve,reject) => upload(req,res,error => {
      if (error instanceof multer.MulterError) {
        reject(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400,'INVALID_LOGO_UPLOAD','Upload one PNG up to 1 MiB'));
      } else if (error) reject(error);
      else resolve();
    }));
    if (!req.file) throw new HttpError(400,'LOGO_REQUIRED','Select a PNG logo');
    const logoPng = await normalizeLogo(req.file.buffer,signal);
    signal.throwIfAborted();
    const kit = await BrandKit.findOneAndUpdate(kitScope(req),{$set:{logoPng,hasLogo:true}},{returnDocument:'after'});
    if (!kit) throw brandMissing();
    res.json({kit:kitView(kit)});
  });
});
brandRouter.get('/kits/:id/logo',requireOwned(BrandKit),async (req,res) => {
  const kit = await BrandKit.findOne(kitScope(req)).select('+logoPng');
  if (!kit?.logoPng?.length) throw brandMissing();
  res.type('image/png').send(kit.logoPng);
});
brandRouter.get('/templates',(_req,res) => {
  res.json({
    templates: Object.entries(templates).map(([id,{name}]) => ({id,name})),
    aspectRatios: THUMBNAIL_ASPECT_RATIOS,
    styles: THUMBNAIL_STYLES,
  });
});
brandRouter.post('/thumbnail',renderAdmission,async (req,res) => {
  const {videoId,kitId,...input} = parse(thumbnailInput,req.body);
  const userId = req.user._id;
  const video = await availableVideo({userId,videoId});
  const kit = kitId && await BrandKit.findOne({userId,_id:kitId}).select('colors hasLogo').lean();
  if (kitId && !kit) throw brandMissing();
  const colors = kit?.colors?.map(color => /^#[a-f\d]{6}$/i.test(color) ? color.slice(1) : undefined);
  const watermark = input.useWatermark && kitId ? await watermarkSnapshot(userId, kitId) : undefined;
  const png = await mediaTask(req,res,signal => generateThumbnail(video,{...input,colors,watermark},signal,req.body));
  res.attachment('clipforge-thumbnail.png').type('png').send(png);
});

async function enrichBrandRenders(userId, rows) {
  if (!rows.length) return [];
  const videoIds = [...new Set(rows.map((row) => row.videoId).filter(Boolean).map(String))];
  const [videos, states] = await Promise.all([
    videoIds.length
      ? Video.find({ userId, _id: { $in: videoIds } }).select('title').lean()
      : [],
    inspectRenderStates(userId, rows),
  ]);
  const videoTitleById = new Map(videos.map((v) => [String(v._id), v.title]));
  return rows.map((row) => brandRenderView(row, {
    videoTitle: videoTitleById.get(String(row.videoId)) ?? null,
    stageMeta: states.get(String(row._id)),
  }));
}

brandRouter.get('/renders', async (req, res) => {
  const filter = { userId: req.user._id, renderKind: 'brand', status: { $ne: 'admitting' } };
  if (typeof req.query.videoId === 'string') {
    if (!/^[a-f0-9]{24}$/.test(req.query.videoId)) throw new HttpError(400, 'INVALID_INPUT', 'Invalid videoId');
    filter.videoId = req.query.videoId;
  }
  const rows = await Short.find(filter).sort({ createdAt: -1 }).limit(30).lean();
  res.json({ renders: await enrichBrandRenders(req.user._id, rows) });
});

brandRouter.post('/renders', renderAdmission, async (req, res) => {
  const { videoId, kitId } = parse(renderCreateInput, req.body);
  const userId = req.user._id;
  await assertShortIndexReady();
  const row = await withVideoLease(userId, videoId, 'render', async (verifyLease, _signal, lease) => {
    const video = await availableVideo({ userId, videoId });
    const bounds = await sourceTimelineForBrand(video);
    if (!bounds || !Number.isFinite(bounds.duration) || bounds.duration <= 0.1) {
      throw new HttpError(422, 'INVALID_VIDEO', 'Source video duration is unavailable or too short');
    }
    const { brandSnapshot, watermark } = await brandSnapshotForKit(userId, kitId);
    await verifyLease();
    const staged = await Short.create({
      userId,
      videoId: video._id,
      renderKind: 'brand',
      brandKitId: kitId,
      brandSnapshot,
      ...(watermark ? { renderWatermark: watermark } : {}),
      title: `${video.title} · ${brandSnapshot.kitName}`.slice(0, 160),
      duration: bounds.duration,
      sourceStart: bounds.start,
      sourceEnd: bounds.end,
      layout: 'gameplay_full',
      status: 'admitting',
      admissionLeaseToken: lease.token,
      delivery: 0,
      attempt: 0,
      renderPercent: 0,
      renderRevision: 1,
    });
    await verifyLease();
    await availableVideo({ userId, videoId });
    const admitted = await Short.findOneAndUpdate(
      { _id: staged._id, userId, status: 'admitting', admissionLeaseToken: lease.token },
      { $set: { status: 'approved', delivery: 1, attempt: 1 }, $unset: { admissionLeaseToken: 1 } },
      { returnDocument: 'after' },
    ).lean();
    if (!admitted) {
      throw new HttpError(409, 'NEEDS_RECOVERY', 'Brand render admission lost lease ownership');
    }
    return admitted;
  });
  await enqueueRenderJob(row);
  const [render] = await enrichBrandRenders(userId, [row]);
  res.status(202).json({ render });
});

brandRouter.get('/renders/:id', requireOwned(Short), async (req, res) => {
  const row = res.locals.resource;
  if (row.renderKind !== 'brand') throw new HttpError(404, 'NOT_FOUND', 'Brand render unavailable');
  const [render] = await enrichBrandRenders(req.user._id, [row]);
  res.json({ render });
});

brandRouter.post('/renders/:id/retry', requireOwned(Short), renderAdmission, async (req, res) => {
  const row = res.locals.resource;
  if (row.renderKind !== 'brand') throw new HttpError(404, 'NOT_FOUND', 'Brand render unavailable');
  const updated = await Short.findOneAndUpdate(
    { userId: req.user._id, _id: row._id, renderKind: 'brand', status: 'approved', attempt: { $gt: maxAttempts } },
    { $set: { status: 'approved', attempt: 1, renderPercent: 0 }, $inc: { delivery: 1 }, $unset: { renderError: 1 } },
    { returnDocument: 'after' },
  ).lean();
  if (!updated) throw new HttpError(409, 'RETRY_UNAVAILABLE', 'Brand render cannot retry from its current state');
  await enqueueRenderJob(updated);
  const [render] = await enrichBrandRenders(req.user._id, [updated]);
  res.json({ render });
});

brandRouter.get('/renders/:id/file', requireOwned(Short), async (req, res) => {
  const row = res.locals.resource;
  if (row.renderKind !== 'brand') throw new HttpError(404, 'NOT_FOUND', 'Rendered MP4 unavailable');
  let file;
  try { file = await readyShortPath(row); } catch { throw new HttpError(404, 'NOT_FOUND', 'Rendered MP4 unavailable'); }
  res.set('Cache-Control', 'private, no-store').type('video/mp4');
  if (req.query.download === '1') res.attachment('clipforge-branded.mp4');
  res.sendFile(file, { dotfiles: 'allow' });
});
