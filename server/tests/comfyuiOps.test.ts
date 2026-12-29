import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerPairedEngineMedia } from './helpers/engineMediaFixture';

let dataDir: string;
let agent: Server | null = null;
let agentUrl = '';
let actions: unknown[] = [];
let actionResponseDelayMs = 0;
let statusRequests = 0;

async function startAgent(): Promise<void> {
  agent = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ops-test-token') {
      res.statusCode = 401;
      res.end('{}');
      return;
    }
    const urlPath = req.url?.startsWith('/ops/comfyui/') ? req.url.slice('/ops/comfyui'.length) : req.url;
    if (urlPath === '/v1/status') {
      statusRequests += 1;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ gpu: { devices: [{ utilizationGpuPercent: 42, powerDrawWatts: 321 }] } }));
      return;
    }
    if (urlPath === '/v1/plugins') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ plugins: [{ id: 'demo', enabled: true }], registry: [] }));
      return;
    }
    if (urlPath === '/v1/plugins/actions' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        actions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        setTimeout(() => {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, restartRequired: true }));
        }, actionResponseDelayMs);
      });
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => agent!.listen(0, '127.0.0.1', resolve));
  const address = agent.address();
  if (!address || typeof address === 'string') throw new Error('missing agent address');
  agentUrl = `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-comfyui-ops-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.COMFYUI_OPS_TOKEN = 'ops-test-token';
  actions = [];
  actionResponseDelayMs = 0;
  statusRequests = 0;
  vi.resetModules();
  await startAgent();
  const engine = await registerPairedEngineMedia({
    origin: agentUrl,
    dataToken: 'ops-test-token',
    media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
  });
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' } });
});

afterEach(async () => {
  const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
  closeAllEngineHardwareConnectionsForTests();
  if (agent) await new Promise<void>((resolve) => agent!.close(() => resolve()));
  agent = null;
  const db = await import('../src/db');
  db.closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.COMFYUI_OPS_BASE_URL;
  delete process.env.COMFYUI_OPS_TOKEN;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('ComfyUI modeled operations client', () => {
  it('keeps retired telemetry disabled and does not recreate its storage', async () => {
    const ops = await import('../src/comfyuiOps');
    const first = await ops.sampleComfyUITelemetry();
    expect(first).toEqual({ available: false, stale: false, sampledAt: null, data: null, error: 'telemetry_disabled' });
    expect(ops.getComfyUIMetrics(0, Date.now() + 1_000)).toEqual([]);
    expect(statusRequests).toBe(0);
    const db = await import('../src/db');
    expect(db.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'comfyui_telemetry_samples'").all()).toEqual([]);
  });

  it('uses maintenance lock and writes actor-aware plugin audit records', async () => {
    const ops = await import('../src/comfyuiOps');
    await expect(ops.applyComfyUIPluginAction('api-key', 'key-1', { action: 'disable', packageId: 'demo' }))
      .resolves.toMatchObject({ ok: true });
    expect(actions).toEqual([expect.objectContaining({ action: 'disable', packageId: 'demo' })]);
    expect(ops.isComfyUIMaintenanceLocked()).toBe(false);
    expect(ops.listComfyUIPluginAudit()).toEqual([
      expect.objectContaining({ actorType: 'api-key', actorId: 'key-1', action: 'disable', packageId: 'demo', status: 'completed' }),
    ]);
  });

  it('holds the maintenance lock while draining the active worker and serializes plugin actions', async () => {
    const auth = await import('../src/auth');
    const owner = auth.createKey('active-owner');
    const db = await import('../src/db');
    const now = Date.now();
    db.getDb().prepare(`
      INSERT INTO comfyui_jobs (
        id, api_key_id, prompt_id, status, source, payload,
        created_at, updated_at, submitted_at, started_at
      ) VALUES ('active-job', ?, 'active-prompt', 'running', 'durable', '{}', ?, ?, ?, ?)
    `).run(owner.id, now, now, now, now);

    actionResponseDelayMs = 75;
    const ops = await import('../src/comfyuiOps');
    const first = ops.applyComfyUIPluginAction('admin', 'admin', { action: 'update', packageId: 'demo' });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(ops.isComfyUIMaintenanceLocked()).toBe(true);
    expect(actions).toEqual([]);

    await expect(ops.applyComfyUIPluginAction('admin', 'other-admin', { action: 'disable', packageId: 'demo' }))
      .rejects.toThrow('maintenance');

    const jobs = await import('../src/comfyuiJobs');
    await expect(jobs.submitComfyUIJob(owner.id, { prompt: {} }))
      .rejects.toMatchObject({ code: 'comfyui_maintenance_locked', statusCode: 423 });

    db.getDb().prepare(`
      UPDATE comfyui_jobs SET status = 'completed', completed_at = ?, updated_at = ? WHERE id = 'active-job'
    `).run(Date.now(), Date.now());
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(actions).toEqual([expect.objectContaining({ action: 'update', packageId: 'demo' })]);
    expect(ops.isComfyUIMaintenanceLocked()).toBe(false);
  });

  it('reports per-window outcome counts and duration percentiles without preflight jobs', async () => {
    const auth = await import('../src/auth');
    const owner = auth.createKey('metrics-owner');
    const db = await import('../src/db');
    const now = Date.now();
    const insert = db.getDb().prepare(`
      INSERT INTO comfyui_jobs (
        id, api_key_id, prompt_id, status, source, payload,
        created_at, updated_at, submitted_at, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)
    `);
    insert.run('completed-fast', owner.id, 'prompt-fast', 'completed', 'durable', now - 1_000, now, now - 900, now - 800, now - 700);
    insert.run('completed-slow', owner.id, 'prompt-slow', 'completed', 'native', now - 2_000, now, now - 1_900, now - 1_800, now - 800);
    insert.run('failed', owner.id, 'prompt-failed', 'failed', 'durable', now - 3_000, now, now - 2_900, now - 2_800, now - 2_300);
    insert.run('preflight', owner.id, 'prompt-preflight', 'failed', 'preflight', now - 500, now, now - 400, now - 300, now - 200);

    const ops = await import('../src/comfyuiOps');
    expect(ops.getComfyUIJobSummary()).toMatchObject({
      lifetime: { submitted: 3, completed: 2, failed: 1, timedOut: 0, durationP50Ms: 500, durationP95Ms: 1000 },
      last24h: { submitted: 3, completed: 2, failed: 1 },
      last7d: { submitted: 3, completed: 2, failed: 1 },
      preflight: { submitted: 1, failed: 1 },
    });
  });
});

describe('durable Admin job detail', () => {
  async function insert(payload: string | null, status = 'queued') {
    const { getDb } = await import('../src/db');
    const owner = (await import('../src/auth')).createKey('Detail owner');
    getDb().prepare(`INSERT INTO comfyui_jobs (id, api_key_id, status, source, payload, outputs, error, created_at, updated_at)
      VALUES ('detail-job', ?, ?, 'native', ?, '[]', 'Bearer error-secret', 1, 2)`).run(owner.id, status, payload);
    return (await import('../src/comfyuiOps')).getAdminComfyUIJobDetail('detail-job');
  }

  it('reads pending payloads offline and recursively redacts credentials without altering parameters', async () => {
    const detail = await insert(JSON.stringify({ prompt: { '1': { class_type: 'Sampler', inputs: {
      seed: 42, text: 'a landscape', api_key: 'secret-key', nested: [{ accessToken: 'secret-token' }],
      url: 'https://user:password@example.test/file?token=secret&size=2',
    } } }, client_id: 'internal-client', extra_data: { cookie: 'private' } }));
    expect(detail).toMatchObject({ jobId: 'detail-job', payloadState: 'available', workflow: {
      '1': { class_type: 'Sampler', inputs: { seed: 42, text: 'a landscape', api_key: '[REDACTED]' } },
    } });
    expect(JSON.stringify(detail)).not.toMatch(/secret-key|secret-token|user:password|token=secret|internal-client|error-secret/);
    expect(statusRequests).toBe(0);
  });

  it('redacts configured URLs, tokens and Hub credentials even in free-form strings', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ comfyuiBaseUrl: 'http://private-worker.test:8188' });
    const detail = await insert(JSON.stringify({ prompt: { '2': { class_type: 'Custom', inputs: {
      text: `http://private-worker.test:8188 route: ${agentUrl} ops-test-token cpx_${'a'.repeat(64)}`,
    } } } }));
    expect(JSON.stringify(detail)).not.toMatch(/private-worker|ops-test-token|cpx_/);
    expect(detail?.apiKeyId).not.toBe('[REDACTED]');
  });

  it.each([null, '{broken', '[]', '{}'])('explicitly reports unavailable legacy parameters: %s', async (payload) => {
    expect(await insert(payload, 'completed')).toMatchObject({ payloadState: 'unavailable', workflow: null });
  });

  it('returns null for unknown jobs', async () => {
    expect((await import('../src/comfyuiOps')).getAdminComfyUIJobDetail('unknown')).toBeNull();
  });
});
