import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const media = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cf-cloud-config-'));
const scratch = path.join(media, 'scratch');
fs.mkdirSync(scratch);
test.after(() => fs.rmSync(media, { recursive: true, force: true }));

function configuration(extra = {}, script = "const {env}=await import('./backend/src/config/env.js'); console.log(JSON.stringify({host:env.host,proxy:env.trustProxy,provider:env.analysisDefaultProvider}))") {
  return spawnSync(process.execPath, ['--input-type=module', '-e',
    script], {
    cwd: new URL('../../', import.meta.url), encoding: 'utf8', timeout: 15000,
    env: { ...process.env, JWT_ACCESS_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32),
      NODE_ENV: 'production', FRONTEND_ORIGIN: 'https://app.example.test', API_HOST: '0.0.0.0',
      TRUST_PROXY: '127.0.0.1/8,::1/128', ANALYSIS_DEFAULT_PROVIDER: 'gemini', MEDIA_ROOT: media,
      MEDIA_SCRATCH_ROOT: scratch, CLIPFORGE_EXPORT_ROOT: '', ...extra },
  });
}

test('cloud bind, exact HTTPS origin and explicit proxy networks preserve safe defaults', () => {
  const result = configuration();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { host: '0.0.0.0', proxy: ['127.0.0.1/8', '::1/128'], provider: 'gemini' });
  for (const extra of [{ TRUST_PROXY: 'true' }, { TRUST_PROXY: '0.0.0.0/0' },
    { FRONTEND_ORIGIN: 'http://app.example.test' }, { FRONTEND_ORIGIN: 'https://app.example.test/path' },
    { ANALYSIS_DEFAULT_PROVIDER: 'unverified' }]) assert.notEqual(configuration(extra).status, 0);
});

test('hosted provider, duration, daily budget and enrollment defaults fail closed without changing local defaults',()=>{
  const result=configuration({ANALYSIS_DEFAULT_PROVIDER:'',MAX_SOURCE_DURATION_SECONDS:'',ENHANCED_ANALYSIS_PER_DAY:'',
    ENROLLMENT_MODE:'',ENROLLMENT_EMAILS:''},`
    const {env}=await import('./backend/src/config/env.js');
    const {sourceDurationLimit,enhancedDailyLimit}=await import('./backend/src/config/resourceLimits.js');
    const {requireEnrollment}=await import('./backend/src/modules/auth/enrollment.js');
    let blocked=false;try{requireEnrollment('new@fixture.test')}catch(error){blocked=error.code==='ENROLLMENT_RESTRICTED'}
    console.log(JSON.stringify({provider:env.analysisDefaultProvider,sourceDurationLimit,enhancedDailyLimit,blocked}));
  `);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{provider:'gemini',sourceDurationLimit:3600,enhancedDailyLimit:3,blocked:true});
});

test('production CORS remains exact, cookies remain secure and proxies are narrowly trusted', () => {
  const result = configuration({}, `
    import assert from 'node:assert/strict'; import request from 'supertest';
    const {app}=await import('./backend/src/app.js');
    const allowed=await request(app).options('/api/auth/logout').set('Origin','https://app.example.test');
    assert.equal(allowed.status,204);assert.equal(allowed.headers['access-control-allow-origin'],'https://app.example.test');
    assert.equal(allowed.headers['access-control-allow-credentials'],'true');
    assert.equal((await request(app).options('/api/auth/logout').set('Origin','https://other.example.test')).status,403);
    const logout=await request(app).post('/api/auth/logout').set('Origin','https://app.example.test');
    assert.equal(logout.status,204);assert.match(logout.headers['set-cookie'][0],/; Secure/);
    assert.match(logout.headers['set-cookie'][0],/SameSite=Strict/);
    assert.equal(app.get('trust proxy fn')('127.0.0.1',0),true);
    assert.equal(app.get('trust proxy fn')('203.0.113.5',0),false);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test('Gemini cloud capabilities remain usable when Ollama and its GPU lock are unavailable', async () => {
  process.env.ANALYSIS_DEFAULT_PROVIDER = 'gemini';
  const { getAnalysisCapabilities, selectedAnalysisProvider } = await import('../src/modules/analysis/analysis.service.js');
  assert.equal(selectedAnalysisProvider(), 'gemini');
  assert.equal(selectedAnalysisProvider('ollama'), 'ollama');
  assert.throws(() => selectedAnalysisProvider('unverified'));
  const capability = await getAnalysisCapabilities({ engine: { health: async () => ({
    providers: { ollama: { status: 'unavailable' }, gemini: { status: 'available',
      configuredModels: { model: 'test-model' }, availableModels: ['test-model'] } },
    ollamaReachable: false, gpuLock: 'unavailable',
  }) } });
  assert.equal(capability.defaultProvider, 'gemini');
  assert.equal(capability.gemini.available, true);
  assert.equal(capability.enhancedAvailable, false);
});
