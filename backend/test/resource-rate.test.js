import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import request from 'supertest';
import { hourlyAdmission } from '../src/middleware/resourceAdmission.js';

test('shared costly-route limit is owner-scoped and leaves cancellation available', async () => {
  process.env.CLIPFORGE_RATE_TEST = '2';
  const limit = hourlyAdmission('CLIPFORGE_RATE_TEST', 2);
  delete process.env.CLIPFORGE_RATE_TEST;
  const app = express();
  app.use((req,_res,next) => { req.user = {_id:req.get('x-fixture-owner')}; next(); });
  app.post(['/render','/batch'],limit,(_req,res) => res.sendStatus(202));
  app.post('/cancel',(_req,res) => res.sendStatus(200));
  app.use((error,_req,res,next) => { void next; res.status(error.status || 500).json({code:error.code}); });
  await request(app).post('/render').set('x-fixture-owner','a').expect(202);
  await request(app).post('/batch').set('x-fixture-owner','a').expect(202);
  const exhausted = await request(app).post('/render').set('x-fixture-owner','a').expect(429);
  assert.equal(exhausted.body.code,'RESOURCE_RATE_LIMIT');
  await request(app).post('/render').set('x-fixture-owner','b').expect(202);
  await request(app).post('/cancel').set('x-fixture-owner','a').expect(200);
});
