import { mkdtempSync, rmSync } from 'fs';
import { createServer, type Server } from 'http';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerPairedEngineMedia } from './helpers/engineMediaFixture';

let dataDir: string;
let hub: Server | null = null;
let agent: Server | null = null;
let hubUrl = '';
let agentUrl = '';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  return `http://127.0.0.1:${address.port}`;
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-comfyui-ops-route-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  process.env.COMFYUI_OPS_TOKEN = 'route-token';
  delete process.env.TRUSTED_LAN_MODE;
  vi.resetModules();
  agent = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer route-token') { res.statusCode = 401; res.end('{}'); return; }
    res.setHeader('content-type', 'application/json');
    const urlPath = req.url?.startsWith('/ops/comfyui/') ? req.url.slice('/ops/comfyui'.length) : req.url;
    if (urlPath === '/v1/status') res.end(JSON.stringify({ gpu: { devices: [] } }));
    else if (urlPath === '/v1/plugins/actions') res.end(JSON.stringify({ ok: true }));
    else if (urlPath === '/v1/plugins') res.end(JSON.stringify({ plugins: [], registry: [] }));
    else if (urlPath === '/v1/models') res.end(JSON.stringify({ models: [{ category: 'checkpoints', filename: 'demo.safetensors', sizeBytes: 12, modifiedAt: 1 }] }));
    else if (urlPath === '/v1/models/download') {
      res.end(JSON.stringify({
        jobId: 'route-download-job',
        status: 'queued',
        category: 'checkpoints',
        filename: 'demo.safetensors',
        downloadedBytes: 0,
        totalBytes: null,
        startedAt: 1,
        updatedAt: 1,
        completedAt: null,
        error: null,
      }));
    } else if (urlPath?.startsWith('/v1/models/download/route-download-job')) {
      if (req.method === 'POST' && urlPath.split('?', 1)[0].endsWith('/cancel')) {
        res.statusCode = 202;
        res.end(JSON.stringify({
          jobId: 'route-download-job',
          status: 'cancelling',
          category: 'checkpoints',
          filename: 'demo.safetensors',
          downloadedBytes: 6,
          totalBytes: 12,
          startedAt: 1,
          updatedAt: 3,
          completedAt: null,
          error: null,
        }));
        return;
      }
      res.end(JSON.stringify({
        jobId: 'route-download-job',
        status: 'completed',
        category: 'checkpoints',
        filename: 'demo.safetensors',
        downloadedBytes: 12,
        totalBytes: 12,
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2,
        error: null,
      }));
    } else if (urlPath?.startsWith('/v1/models/downloads')) {
      res.end(JSON.stringify({
        downloads: [{
          jobId: 'route-download-job',
          status: 'running',
          category: 'checkpoints',
          filename: 'demo.safetensors',
          downloadedBytes: 6,
          totalBytes: 12,
          startedAt: 1,
          updatedAt: 2,
          completedAt: null,
          error: null,
        }],
      }));
    } else if (urlPath === '/v1/models/delete') res.end(JSON.stringify({ ok: true }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  agentUrl = await listen(agent);
  const engine = await registerPairedEngineMedia({
    origin: agentUrl,
    dataToken: 'route-token',
    media: [{ id: 'comfyui', name: 'ComfyUI', kind: 'comfyui', ops: true }],
  });
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ comfyuiEngine: { deviceId: engine.deviceId, serviceId: 'comfyui' } });
});

afterEach(async () => {
  const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
  closeAllEngineHardwareConnectionsForTests();
  if (hub) await new Promise<void>((resolve) => hub!.close(() => resolve()));
  if (agent) await new Promise<void>((resolve) => agent!.close(() => resolve()));
  hub = null;
  agent = null;
  const db = await import('../src/db');
  db.closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.COMFYUI_OPS_TOKEN;
  delete process.env.COMFYUI_OPS_BASE_URL;
  delete process.env.TRUSTED_LAN_MODE;
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('ComfyUI operations routes', () => {
  it('requires the explicit API-key capability for shared plugin actions', async () => {
    const auth = await import('../src/auth');
    const created = auth.createKey('operator');
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const request = () => fetch(`${hubUrl}/api/comfyui/plugins/actions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'disable', packageId: 'demo' }),
    });
    expect((await request()).status).toBe(403);
    auth.updateKey(created.id, { capabilities: { 'comfyui.plugins.manage': true } });
    expect((await request()).status).toBe(200);

    const rollback = await fetch(`${hubUrl}/api/comfyui/plugins/actions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${created.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'rollback', packageId: 'demo' }),
    });
    expect(rollback.status).toBe(403);
  });

  it('reports unavailable model management when only legacy Ops env is set', async () => {
    const { saveServiceConfig } = await import('../src/serviceConfig');
    saveServiceConfig({ comfyuiEngine: null });
    const auth = await import('../src/auth');
    const created = auth.createKey('model-user');
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const models = await fetch(`${hubUrl}/api/comfyui/models`, {
      headers: { Authorization: `Bearer ${created.key}` },
    });
    expect(models.status).toBe(502);
  });

  it('exposes global status and plugin inventory only through Admin auth', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const status = await fetch(`${hubUrl}/admin/api/comfyui/status`);
    expect(status.status).toBe(200);
    await expect(status.json()).resolves.toMatchObject({
      telemetry: { available: false, error: 'telemetry_disabled' },
      queue: { running: [], pending: [] },
    });
    const metrics = await fetch(`${hubUrl}/admin/api/comfyui/metrics`);
    expect(metrics.status).toBe(200);
    await expect(metrics.json()).resolves.toEqual({ samples: [] });
    expect((await fetch(`${hubUrl}/admin/api/comfyui/plugins`)).status).toBe(200);
  });

  it('rejects anonymous and ordinary API-key access to job detail', async () => {
    const { createApp } = await import('../src/server');
    const owner = (await import('../src/auth')).createKey('ordinary owner');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    expect((await fetch(`${hubUrl}/admin/api/comfyui/jobs/missing`, { redirect: 'manual' })).status).toBe(302);
    expect((await fetch(`${hubUrl}/admin/api/comfyui/jobs/missing`, { redirect: 'manual', headers: { Authorization: `Bearer ${owner.key}` } })).status).toBe(302);
  });

  it('serves no-store durable job detail offline, hides transport data and returns 404 for unknown jobs', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    const owner = (await import('../src/auth')).createKey('Detail owner');
    const { getDb } = await import('../src/db');
    getDb().prepare(`INSERT INTO comfyui_jobs (id, api_key_id, status, source, payload, created_at, updated_at)
      VALUES ('admin-detail-job', ?, 'queued', 'native', ?, 1, 2)`).run(owner.id,
      JSON.stringify({ prompt: { '1': { class_type: 'Test', inputs: { seed: 5, password: 'private-password' } } }, client_id: 'internal-hash' }));
    const { closeAllEngineHardwareConnectionsForTests } = await import('../src/engineHardwareFrames');
    closeAllEngineHardwareConnectionsForTests();
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const response = await fetch(`${hubUrl}/admin/api/comfyui/jobs/admin-detail-job`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const detail = await response.json();
    expect(detail).toMatchObject({ jobId: 'admin-detail-job', payloadState: 'available', promptId: null });
    expect(JSON.stringify(detail)).not.toMatch(/private-password|internal-hash/);
    const missing = await fetch(`${hubUrl}/admin/api/comfyui/jobs/unknown`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });

  it('exposes shared model management and paginated jobs to Admin', async () => {
    process.env.TRUSTED_LAN_MODE = '1';
    const { createApp } = await import('../src/server');
    hub = createServer(createApp());
    hubUrl = await listen(hub);
    const jobs = await fetch(`${hubUrl}/admin/api/comfyui/jobs?limit=1&offset=0`);
    expect(jobs.status).toBe(200);
    await expect(jobs.json()).resolves.toMatchObject({
      total: expect.any(Number),
      limit: 1,
      offset: 0,
      hasMore: false,
    });

    expect((await fetch(`${hubUrl}/admin/api/comfyui/models`)).status).toBe(200);
    expect((await fetch(`${hubUrl}/admin/api/comfyui/models/downloads`)).status).toBe(200);
  });
});
