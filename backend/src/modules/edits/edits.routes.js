import { Router } from 'express';
import { renderAdmission } from '../../middleware/resourceAdmission.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { HttpError } from '../../utils/httpError.js';
import { getCaptionTranscript, getOwnedEdit, reEditOwnedEdit, saveOwnedEdit } from './edits.service.js';

import { cancelExport, renderStatus, startExport } from './edits.render.js';

export const editsRouter = Router();
editsRouter.use(requireAuth);
editsRouter.param('id', (req, res, next, id) => next(/^[0-9a-f]{24}$/.test(id) ? undefined :
  new HttpError(404, 'NOT_FOUND', 'Edit unavailable')));
function send(res, edit) {
  res.set('Cache-Control', 'no-store').set('ETag', '"' + edit.version + '"').json(edit);
}
editsRouter.get('/:id', async (req, res) => send(res, await getOwnedEdit(req.user._id, req.params.id)));
editsRouter.get('/:id/caption-transcript', async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await getCaptionTranscript(req.user._id, req.params.id, req.query.latest === '1'));
});
editsRouter.get('/:id/render-status', async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await renderStatus(req.user._id, req.params.id));
});
editsRouter.post('/:id/render', renderAdmission, async (req, res) => {
  const header = req.get('If-Match');
  if (!header) throw new HttpError(428, 'VERSION_REQUIRED', 'If-Match required');
  const revision = /^"([1-9]\d*)"$/.exec(header);
  if (!revision || !Number.isSafeInteger(Number(revision[1])) || Object.keys(req.body ?? {}).length) {
    throw new HttpError(400, 'INVALID_INPUT', 'Expected a quoted revision and empty body');
  }
  res.status(202).set('Cache-Control', 'no-store').json(await startExport(req.user._id, req.params.id, Number(revision[1])));
});
editsRouter.post('/:id/render/cancel', async (req, res) => {
  if (Object.keys(req.body ?? {}).length) {
    throw new HttpError(400, 'INVALID_INPUT', 'Expected an empty body');
  }
  const match = /^"([1-9]\d*)"$/.exec(req.get('If-Match') ?? '');
  if (!match || !Number.isSafeInteger(Number(match[1]))) throw new HttpError(428, 'DELIVERY_REQUIRED', 'Expected current export delivery in If-Match');
  const result = await cancelExport(req.user._id, req.params.id, Number(match[1]));
  res.status(result.status === 'cancelling' ? 202 : 200).set('Cache-Control', 'no-store').json(result);
});
editsRouter.post('/:id/re-edit', async (req, res) => {
  if (Object.keys(req.body ?? {}).length) {
    throw new HttpError(400, 'INVALID_INPUT', 'Expected an empty body');
  }
  res.status(201).set('Cache-Control', 'no-store').json(await reEditOwnedEdit(req.user._id, req.params.id));
});
editsRouter.put('/:id', async (req, res) => {
  const header = req.get('If-Match');
  if (!header) throw new HttpError(428, 'VERSION_REQUIRED', 'If-Match required');
  const revision = /^"([1-9]\d*)"$/.exec(header);
  if (!revision || !Number.isSafeInteger(Number(revision[1])) || !req.body?.edl || Object.keys(req.body).length !== 1) {
    throw new HttpError(400, 'INVALID_INPUT', 'Expected a quoted revision and an edl document');
  }
  send(res, await saveOwnedEdit(req.user._id, req.params.id, Number(revision[1]), req.body.edl));
});
