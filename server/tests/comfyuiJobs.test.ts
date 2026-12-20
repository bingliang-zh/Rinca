import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-comfyui-jobs-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dataDir;
  vi.resetModules();
  const { saveServiceConfig } = await import('../src/serviceConfig');
  saveServiceConfig({ comfyuiBaseUrl: 'http://comfyui.test' });
});

afterEach(async () => {
  const db = await import('../src/db');
  db.closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  delete process.env.COMFYUI_BASE_URL;
  vi.unstubAllGlobals();
  vi.resetModules();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('ComfyUI durable job scheduler', () => {
  it('registers completed native history outputs before they can be viewed', async () => {
    const auth = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const { getDb } = await import('../src/db');
    const owner = auth.createKey('history-owner');
    const other = auth.createKey('other-owner');
    const output = { filename: 'render.mp4', subfolder: 'video/demo', type: 'output' };
    const history = { upstream: { status: { completed: true }, outputs: { '1': { videos: [output] } } } };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(history), { status: 200 })));
    getDb().prepare(`INSERT INTO comfyui_jobs(id, api_key_id, status, prompt_id, created_at, updated_at)
      VALUES (?, ?, 'running', 'upstream', 1, 1)`).run('job', owner.id);

    expect(await jobs.getComfyUINativeHistory(owner.id, 'job')).toHaveProperty('job');
    expect(jobs.canAccessComfyUIOutput(owner.id, output.filename, output.subfolder, output.type)).toBe(true);
    expect(jobs.canAccessComfyUIOutput(other.id, output.filename, output.subfolder, output.type)).toBe(false);
    getDb().prepare("UPDATE comfyui_jobs SET status = 'running', outputs = '[]' WHERE id = 'job'").run();
    expect(await jobs.getComfyUINativeHistory(owner.id)).toHaveProperty('upstream');
    expect(jobs.canAccessComfyUIOutput(owner.id, output.filename, output.subfolder, output.type)).toBe(true);
    getDb().prepare("UPDATE comfyui_jobs SET status = 'cancelled', outputs = '[]' WHERE id = 'job'").run();
    expect(await jobs.getComfyUINativeHistory(owner.id, 'job')).toEqual({});
    expect(jobs.canAccessComfyUIOutput(owner.id, output.filename, output.subfolder, output.type)).toBe(false);
    getDb().prepare("UPDATE comfyui_jobs SET status = 'running' WHERE id = 'job'").run();
    history.upstream.status = { completed: true, status_str: 'error' } as typeof history.upstream.status;
    await jobs.getComfyUINativeHistory(owner.id, 'job');
    expect(jobs.canAccessComfyUIOutput(owner.id, output.filename, output.subfolder, output.type)).toBe(false);
  });

  it('does not resurrect a job cancelled while prompt submission is in flight', async () => {
    let promptStarted!: () => void;
    let releasePrompt!: () => void;
    const promptStartedPromise = new Promise<void>((resolve) => { promptStarted = resolve; });
    const promptGate = new Promise<void>((resolve) => { releasePrompt = resolve; });
    const deletedPromptIds: string[] = [];

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/queue') && (!init?.method || init.method === 'GET')) {
        return new Response(JSON.stringify({ queue_running: [], queue_pending: [] }), { status: 200 });
      }
      if (url.endsWith('/prompt')) {
        promptStarted();
        await promptGate;
        return new Response(JSON.stringify({ prompt_id: 'orphaned-prompt' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/queue') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        deletedPromptIds.push(...(Array.isArray(body.delete) ? body.delete : []));
        return new Response('{}', { status: 200 });
      }
      throw new Error(`unexpected upstream request: ${url}`);
    }));

    const auth = await import('../src/auth');
    const jobs = await import('../src/comfyuiJobs');
    const db = await import('../src/db');
    const owner = auth.createKey('race-owner');
    const submission = jobs.submitComfyUIJob(owner.id, { prompt: {} });

    await promptStartedPromise;
    const row = db.getDb().prepare(`
      SELECT id, status
      FROM comfyui_jobs
      WHERE api_key_id = ?
    `).get(owner.id) as { id: string; status: string };
    expect(row.status).toBe('submitting');

    const cancellation = jobs.cancelComfyUIJob(owner.id, row.id);
    releasePrompt();

    expect(await cancellation).toBe(true);
    expect((await submission).status).toBe('cancelled');
    expect(db.getDb().prepare('SELECT status, prompt_id AS promptId FROM comfyui_jobs WHERE id = ?').get(row.id))
      .toEqual({ status: 'cancelled', promptId: null });
    expect(deletedPromptIds).toEqual(['orphaned-prompt']);
  });
});
