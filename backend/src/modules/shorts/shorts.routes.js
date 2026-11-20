import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../middleware/requireAuth.js';
import { requireOwned } from '../../middleware/requireOwned.js';
import { Moment } from '../../models/media.js';
import { Short } from '../../models/shorts.js';
import { HttpError } from '../../utils/httpError.js';
import { attemptPath, checkOutput } from './shorts.media.js';
import { createShort, publicShort, transition } from './shorts.service.js';

export const shortsRouter = Router();
const owned = [requireAuth, requireOwned(Short)];
function parse(schema, body) {
  const result = schema.safeParse(body ?? {});
  if (!result.success) throw new HttpError(400, 'INVALID_INPUT', 'Invalid Short request');
  return result.data;
}
shortsRouter.post('/moments/:id/shorts', requireAuth, requireOwned(Moment), async (req, res) => {
  const { layout } = parse(z.strictObject({ layout: z.enum(['gameplay_full','blur_fill']).default('gameplay_full') }), req.body);
  res.status(201).json({ short: publicShort(await createShort(req.user._id, res.locals.resource, layout)) });
});
shortsRouter.get('/shorts', requireAuth, async (req, res) => {
  const rows = await Short.find({ userId: req.user._id, delivery: { $exists: true }, editId: { $type: 'objectId' } })
    .sort({ createdAt: -1 }).lean();
  res.json({ shorts: rows.map(publicShort) });
});
for (const action of ['approve','reject','retry']) {
  shortsRouter.post('/shorts/:id/' + action, owned, async (req, res) => {
    const { delivery } = parse(z.strictObject({ delivery: z.number().int().nonnegative() }), req.body);
    res.json({ short: publicShort(await transition(req.user._id, res.locals.resource._id, action, delivery)) });
  });
}
shortsRouter.get('/shorts/:id/file', owned, async (req, res) => {
  const short = res.locals.resource;
  const missing = new HttpError(404, 'NOT_FOUND', 'Rendered Short unavailable');
  if (short.status !== 'ready' || !short.attemptToken) throw missing;
  let file;
  try {
    file = await attemptPath(short, short.attemptToken);
    if (file !== short.renderPath) throw missing;
    await checkOutput(file);
  } catch { throw missing; }
  res.set('Cache-Control','private, no-store').type('video/mp4').sendFile(file);
});

