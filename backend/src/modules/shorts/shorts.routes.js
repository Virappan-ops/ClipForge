import { Router } from 'express';
import { renderAdmission } from '../../middleware/resourceAdmission.js';
import { z } from 'zod';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { Moment } from '../../models/media.js';
import { Short } from '../../models/shorts.js';
import { HttpError } from '../../utils/httpError.js';
import { storageUsage } from '../videos/storageUsage.js';
import { copyExport } from './exportCopy.js';
import { readyShortPath } from './shorts.media.js';
import { manualDraft, createShort, publicShort, transition } from './shorts.service.js';
import {
  batchActionInputSchema,
  batchShortsAction,
  customizeInputSchema,
  customizeShort,
  getShortCaptions,
  getShortCaptionsSrt,
} from './customize.service.js';
import { inspectRenderStates } from '../../jobs/renderQueue.js';
import { deleteShortForUser } from './shorts.delete.js';

export const shortsRouter = Router();
const owned = [requireAuth, requireOwned(Short)];
function parse(schema, body) {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new HttpError(400, 'INVALID_INPUT', 'Invalid Short request');
  return result.data;
}
shortsRouter.post('/videos/:id/manual-draft', requireAuth, async (req,res) => {
  const id = parse(z.string().regex(/^[a-f0-9]{24}$/), req.params.id);
  res.json({ short: publicShort(await manualDraft(req.user._id, id)) });
});
shortsRouter.post('/moments/:id/shorts', requireAuth, requireOwned(Moment), async (req, res) => {
  const { layout } = parse(z.strictObject({ layout: z.enum(['gameplay_full','blur_fill']).default('gameplay_full') }), req.body);
  res.status(201).json({ short: publicShort(await createShort(req.user._id, res.locals.resource, layout)) });
});
shortsRouter.get('/shorts', requireAuth, async (req, res) => {
  const rows = await Short.find({
    userId: req.user._id, status: { $nin: ['deleting', 'deleted'] }, delivery: { $exists: true }, editId: { $type: 'objectId' }, renderKind: { $ne: 'brand' },
  }).sort({ createdAt: -1 }).lean();
  const states = await inspectRenderStates(req.user._id, rows);
  res.json({ shorts: rows.map((row) => publicShort(row, states.get(String(row._id)))) });
});
shortsRouter.delete('/shorts/:id', requireAuth, async (req, res) => {
  await deleteShortForUser(req.user._id, req.params.id);
  res.json({ deleted: true });
});
for (const action of ['approve','reject','retry']) {
  shortsRouter.post('/shorts/:id/' + action, owned, ...(action === 'reject' ? [] : [renderAdmission]), async (req, res) => {
    const { delivery } = parse(z.strictObject({ delivery: z.number().int().nonnegative() }), req.body);
    const updated = await transition(req.user._id, res.locals.resource._id, action, delivery);
    const states = await inspectRenderStates(req.user._id, [updated]);
    res.json({ short: publicShort(updated, states.get(String(updated._id))) });
  });
}
shortsRouter.get('/shorts/:id/file', owned, async (req, res) => {
  const short = res.locals.resource;
  const missing = new HttpError(404, 'NOT_FOUND', 'Rendered Short unavailable');
  let file;
  try { file = await readyShortPath(short); } catch { throw missing; }
  res.set('Cache-Control','private, no-store').type('video/mp4').sendFile(file, { dotfiles: 'allow' });
});

shortsRouter.get('/storage', requireAuth, async (req,res) => {
  res.set('Cache-Control','private, no-store').json(await storageUsage(req.user));
});
shortsRouter.post('/shorts/:id/export-copy', owned, async (req,res) => {
  const short = res.locals.resource;
  let source;
  try { source = await readyShortPath(short); }
  catch { throw new HttpError(409,'RENDER_UNAVAILABLE','A verified ready render is required'); }
  const name = await copyExport(source,short);
  res.status(201).json({ name });
});

shortsRouter.get('/shorts/:id/captions', owned, async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(await getShortCaptions(req.user._id, res.locals.resource._id));
});

shortsRouter.get('/shorts/:id/captions.srt', owned, async (req, res) => {
  const srt = await getShortCaptionsSrt(req.user._id, res.locals.resource._id);
  const safeId = encodeURIComponent(String(res.locals.resource._id));
  res
    .set('Cache-Control', 'private, no-store')
    .set('Content-Disposition', `attachment; filename="${safeId}.srt"`)
    .type('application/x-subrip; charset=utf-8')
    .send(srt);
});

shortsRouter.patch('/shorts/:id/customize', owned, async (req, res) => {
  const input = parse(customizeInputSchema, req.body);
  res.set('Cache-Control', 'private, no-store').json(await customizeShort(req.user._id, res.locals.resource._id, input));
});

shortsRouter.post('/shorts/batch-action', requireAuth, renderAdmission, async (req, res) => {
  const input = parse(batchActionInputSchema, req.body);
  res.json(await batchShortsAction(req.user._id, input));
});
