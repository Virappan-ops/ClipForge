import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { BrandKit } from '../../models/brand.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { HttpError } from '../../utils/httpError.js';
import { availableVideo } from '../analysis/analysis.service.js';
import { brandMissing, kitView, watermarkPositions } from './brand.service.js';
import { generateThumbnail, logoInputLimit, normalizeLogo } from './brand.media.js';
import templates from './thumbnail-templates.json' with { type:'json' };

const id = z.string().regex(/^[a-f0-9]{24}$/);
const kitInput = z.strictObject({
  name:z.string().trim().min(1).max(80),
  colors:z.array(z.string().regex(/^#[a-f\d]{6}$/i)).min(1).max(5),
  watermark:z.strictObject({pos:z.enum(watermarkPositions),opacity:z.number().min(0).max(1),scale:z.number().min(.05).max(.25)}),
});
const thumbnailInput = z.strictObject({videoId:id,kitId:id.optional(),
  seconds:z.number().nonnegative(),template:z.enum(Object.keys(templates)),title:z.string().min(1).max(160)});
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
  res.json({templates:Object.entries(templates).map(([id,{name}]) => ({id,name}))});
});
brandRouter.post('/thumbnail',async (req,res) => {
  const {videoId,kitId,...input} = parse(thumbnailInput,req.body);
  const userId = req.user._id;
  const video = await availableVideo({userId,videoId});
  const kit = kitId && await BrandKit.findOne({userId,_id:kitId}).select('colors').lean();
  if (kitId && !kit) throw brandMissing();
  const colors = kit?.colors?.map(color => /^#[a-f\d]{6}$/i.test(color) ? color.slice(1) : undefined);
  const png = await mediaTask(req,res,signal => generateThumbnail(video,{...input,colors},signal));
  res.attachment('clipforge-thumbnail.png').type('png').send(png);
});
