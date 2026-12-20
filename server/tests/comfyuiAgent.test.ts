import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
let dir: string;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'comfy-agent-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  vi.resetModules();
  (await import('../src/serviceConfig')).saveServiceConfig({
    comfyuiBaseUrl: 'http://worker.test',
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).endsWith('/system_stats'))
        return Response.json({ system: { argv: ['main.py'] } });
      return Response.json({
        queue_running: [[1, 'external']],
        queue_pending: [[2, 'external2']],
      });
    }),
  );
});
afterEach(async () => {
  (await import('../src/comfyuiJobs')).stopComfyUIJobMonitorForTests();
  (await import('../src/db')).closeDbForTests();
  delete process.env.AI_PROXY_HUB_DATA_DIR;
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});
it('admits more than 1000 jobs without an owner backlog cap', async () => {
  const owner = (await import('../src/auth')).createKey('owner');
  const { submitComfyUIJob } = await import('../src/comfyuiJobs');
  for (let n = 0; n < 1002; n++)
    await submitComfyUIJob(owner.id, { prompt: {} });
  expect(
    (await import('../src/db'))
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM comfyui_jobs')
      .get(),
  ).toEqual({ n: 1002 });
});
it('retains exact-cutoff and active jobs while expiring every old terminal status', async () => {
  const db = (await import('../src/db')).getDb();
  const owner = (await import('../src/auth')).createKey('owner');
  const now = Date.now();
  const cutoff = now - 90 * 86400000;
  for (const status of [
    'completed',
    'failed',
    'cancelled',
    'timed_out',
    'queued',
    'running',
    'submitting',
  ]) {
    db.prepare(
      'INSERT INTO comfyui_jobs(id,api_key_id,status,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?)',
    ).run(
      status,
      owner.id,
      status,
      1,
      cutoff - 1,
      status === 'failed' ? null : cutoff - 1,
    );
  }
  db.prepare(
    'INSERT INTO comfyui_jobs(id,api_key_id,status,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?)',
  ).run('boundary', owner.id, 'completed', 1, cutoff, cutoff);
  await (await import('../src/comfyuiMaintenance')).maintainComfyUIOnce(now);
  expect(db.prepare('SELECT id FROM comfyui_jobs ORDER BY id').all()).toEqual([
    { id: 'boundary' },
    { id: 'queued' },
    { id: 'running' },
    { id: 'submitting' },
  ]);
});
it('parses upload arguments and distinguishes missing metadata from absent option', async () => {
  const { parseUploadLimit } = await import('../src/comfyuiUploads');
  expect(parseUploadLimit({ system: { argv: ['main.py'] } })).toBe(
    100 * 1024 * 1024,
  );
  expect(
    parseUploadLimit({
      system: { argv: ['--max-upload-size', '2', '--max-upload-size=3.5'] },
    }),
  ).toBe(3.5 * 1024 * 1024);
  expect(() => parseUploadLimit({})).toThrow();
  expect(() =>
    parseUploadLimit({ system: { argv: ['--max-upload-size', 'oops'] } }),
  ).toThrow();
});
it('reuses only owned verified content early and physically deduplicates cross-owner uploads', async () => {
  const auth = await import('../src/auth');
  const a = auth.createKey('a');
  const b = auth.createKey('b');
  const store = await import('../src/comfyuiUploads');
  const bytes = Buffer.from('identical input');
  const meta = {
    filename: 'input.png',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const first = await store.beginUpload(a.id, meta);
  expect(first.upload_required).toBe(true);
  await store.appendUpload(a.id, first.transfer_id!, bytes);
  const fa = await store.finishUpload(a.id, first.transfer_id!);
  expect((await store.beginUpload(a.id, meta)).upload_required).toBe(false);
  const other = await store.beginUpload(b.id, meta);
  expect(other.upload_required).toBe(true);
  await store.appendUpload(b.id, other.transfer_id!, bytes);
  const fb = await store.finishUpload(b.id, other.transfer_id!);
  expect(fa.file_id).not.toBe(fb.file_id);
  const db = (await import('../src/db')).getDb();
  expect(
    db.prepare('SELECT COUNT(*) AS n FROM comfyui_input_blobs').get(),
  ).toEqual({ n: 1 });
  expect(() => store.ownedInput(a.id, fb.file_id)).toThrow();
});
it('rejects digest mismatches before creating a verified reference', async () => {
  const owner = (await import('../src/auth')).createKey('owner');
  const s = await import('../src/comfyuiUploads');
  const u = await s.beginUpload(owner.id, {
    filename: 'test.png',
    size: 3,
    sha256: '0'.repeat(64),
  });
  await s.appendUpload(owner.id, u.transfer_id!, Buffer.from('bad'));
  await expect(s.finishUpload(owner.id, u.transfer_id!)).rejects.toThrow();
  expect(
    (await import('../src/db'))
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM comfyui_input_files')
      .get(),
  ).toEqual({ n: 0 });
});
it('counts external queued work and stale accepted jobs against the window of two', async () => {
  let prompts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      String(url).endsWith('/queue')
        ? Response.json({ queue_running: [[1, 'external']], queue_pending: [] })
        : Response.json({ prompt_id: `prompt-${++prompts}` }),
    ),
  );
  const owner = (await import('../src/auth')).createKey('window');
  const j = await import('../src/comfyuiJobs');
  for (let n = 0; n < 5; n++)
    await j.submitComfyUIJob(owner.id, { prompt: {} });
  expect(prompts).toBe(1);
  expect(
    (await import('../src/db'))
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM comfyui_jobs WHERE prompt_id IS NULL')
      .get(),
  ).toEqual({ n: 4 });
});
it('does not dispatch when the upstream queue cannot be inspected', async () => {
  let prompts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (String(url).endsWith('/queue')) throw new Error('offline');
      prompts++;
      return Response.json({ prompt_id: 'unexpected' });
    }),
  );
  const o = (await import('../src/auth')).createKey('offline');
  const j = await import('../src/comfyuiJobs');
  expect((await j.submitComfyUIJob(o.id, { prompt: {} })).status).toBe(
    'queued',
  );
  expect(prompts).toBe(0);
});
it('retains shared retry inputs until all referencing terminal tasks expire', async () => {
  const a = (await import('../src/auth')).createKey('a');
  const b = (await import('../src/auth')).createKey('b');
  const s = await import('../src/comfyuiUploads');
  const bytes = Buffer.from('retained');
  const meta = {
    filename: 'input.png',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  const refs = [];
  for (const owner of [a, b]) {
    const u = await s.beginUpload(owner.id, meta);
    await s.appendUpload(owner.id, u.transfer_id!, bytes);
    refs.push(await s.finishUpload(owner.id, u.transfer_id!));
  }
  const { submitAgentTask } = await import('../src/comfyuiAgentWebsocket');
  const old = await submitAgentTask(a.id, {
    submission_id: 'old',
    input_files: [refs[0].file_id],
    prompt: { n: { inputs: { image: refs[0].input_ref } } },
  });
  const active = await submitAgentTask(b.id, {
    submission_id: 'active',
    input_files: [refs[1].file_id],
    prompt: { n: { inputs: { image: refs[1].input_ref } } },
  });
  const db = (await import('../src/db')).getDb();
  const now = Date.now();
  db.prepare(
    "UPDATE comfyui_jobs SET status='completed', completed_at=? WHERE id=?",
  ).run(now - 91 * 86400000, old.task_id);
  await (await import('../src/comfyuiMaintenance')).maintainComfyUIOnce(now);
  expect(() => s.ownedInput(a.id, refs[0].file_id)).toThrow();
  expect(s.ownedInput(b.id, refs[1].file_id)).toBeTruthy();
  db.prepare(
    "UPDATE comfyui_jobs SET status='completed', completed_at=? WHERE id=?",
  ).run(now, active.task_id);
  await (
    await import('../src/comfyuiMaintenance')
  ).maintainComfyUIOnce(now + 89 * 86400000);
  expect(s.ownedInput(b.id, refs[1].file_id)).toBeTruthy();
  await (
    await import('../src/comfyuiMaintenance')
  ).maintainComfyUIOnce(now + 91 * 86400000);
  expect(
    db.prepare('SELECT COUNT(*) AS n FROM comfyui_input_blobs').get(),
  ).toEqual({ n: 0 });
});
it('materializes staged inputs only during dispatch and before prompt submission', async () => {
  const o = (await import('../src/auth')).createKey('dispatch');
  const s = await import('../src/comfyuiUploads');
  const bytes = Buffer.from('deferred');
  const u = await s.beginUpload(o.id, {
    filename: 'image.png',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  });
  await s.appendUpload(o.id, u.transfer_id!, bytes);
  const f = await s.finishUpload(o.id, u.transfer_id!);
  const { submitAgentTask } = await import('../src/comfyuiAgentWebsocket');
  const task = await submitAgentTask(o.id, {
    submission_id: 'deferred',
    input_files: [f.file_id],
    prompt: { n: { inputs: { image: f.input_ref } } },
  });
  await (await import('../src/comfyuiJobs')).dispatchNextComfyUIJob();
  const order: string[] = [];
  vi.spyOn(
    await import('../src/comfyuiNative'),
    'ensureComfyUser',
  ).mockResolvedValue('user');
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/queue'))
        return Response.json({ queue_running: [], queue_pending: [] });
      if (String(url).endsWith('/system_stats'))
        return Response.json({ system: { argv: ['main.py'] } });
      if (String(url).endsWith('/upload/image')) {
        order.push('upload');
        let data = '';
        for await (const chunk of init!.body as any) data += chunk.toString();
        expect(data).toContain('deferred');
        return Response.json({
          name: f.input_ref.split('/').at(-1),
          subfolder: f.input_ref.slice(0, f.input_ref.lastIndexOf('/')),
          type: 'input',
        });
      }
      if (String(url).endsWith('/prompt')) {
        order.push('prompt');
        return Response.json({ prompt_id: 'prepared' });
      }
      throw new Error('Unexpected path');
    }),
  );
  await (await import('../src/comfyuiJobs')).dispatchNextComfyUIJob();
  expect(order).toEqual(['upload', 'prompt']);
  expect(
    (await import('../src/comfyuiJobs')).getComfyUIJob(o.id, task.task_id)
      ?.prompt_id,
  ).toBe('prepared');
});
it('rejects empty limit flags and rounds byte ties like upstream Python', async () => {
  const { parseUploadLimit } = await import('../src/comfyuiUploads');
  for (const argv of [
    ['--max-upload-size='],
    ['--max-upload-size'],
    ['--max-upload-size', '0x10'],
  ])
    expect(() => parseUploadLimit({ system: { argv } })).toThrow();
  expect(
    parseUploadLimit({
      system: { argv: ['--max-upload-size', String(2.5 / 1048576)] },
    }),
  ).toBe(2);
  expect(
    parseUploadLimit({ system: { argv: ['--max-upload-size', '0'] } }),
  ).toBe(0);
});
it('streams files larger than the former 64 MiB cap without a chunk cap', async () => {
  const owner = (await import('../src/auth')).createKey('large');
  const store = await import('../src/comfyuiUploads');
  const chunk = Buffer.alloc(4 * 1024 * 1024, 42);
  const hash = createHash('sha256');
  for (let i = 0; i < 17; i++) hash.update(chunk);
  const upload = await store.beginUpload(owner.id, {
    filename: 'large.png',
    size: chunk.length * 17,
    sha256: hash.digest('hex'),
  });
  for (let i = 0; i < 17; i++)
    await store.appendUpload(owner.id, upload.transfer_id!, chunk);
  const file = await store.finishUpload(owner.id, upload.transfer_id!);
  expect(file.size).toBe(68 * 1024 * 1024);
});
it('cleans terminal history across bounded maintenance batches', async () => {
  const owner = (await import('../src/auth')).createKey('cleanup');
  const db = (await import('../src/db')).getDb();
  const insert = db.prepare(
    "INSERT INTO comfyui_jobs(id,api_key_id,status,created_at,updated_at,completed_at) VALUES(?,?,'completed',1,1,1)",
  );
  for (let i = 0; i < 501; i++) insert.run(`old-${i}`, owner.id);
  await (await import('../src/comfyuiMaintenance')).maintainComfyUIOnce();
  expect(db.prepare('SELECT COUNT(*) AS n FROM comfyui_jobs').get()).toEqual({
    n: 0,
  });
});
it('rotates owners and preserves FIFO while sharing two dispatch slots', async () => {
  const { createKey } = await import('../src/auth');
  const a = createKey('a');
  const b = createKey('b');
  const jobs = await import('../src/comfyuiJobs');
  const a1 = await jobs.submitComfyUIJob(a.id, { prompt: { marker: 'a1' } });
  const a2 = await jobs.submitComfyUIJob(a.id, { prompt: { marker: 'a2' } });
  const b1 = await jobs.submitComfyUIJob(b.id, { prompt: { marker: 'b1' } });
  const db = (await import('../src/db')).getDb();
  db.prepare('UPDATE comfyui_jobs SET created_at=1 WHERE api_key_id=?').run(
    a.id,
  );
  db.prepare('UPDATE comfyui_jobs SET created_at=2 WHERE api_key_id=?').run(
    b.id,
  );
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/queue'))
        return Response.json({ queue_running: [], queue_pending: [] });
      calls.push(JSON.parse(String(init?.body)).prompt.marker);
      return Response.json({ prompt_id: `p-${calls.length}` });
    }),
  );
  await Promise.all(
    Array.from({ length: 10 }, () => jobs.dispatchNextComfyUIJob()),
  );
  await jobs.dispatchNextComfyUIJob();
  await jobs.dispatchNextComfyUIJob();
  expect(calls).toEqual(['a1', 'b1']);
  expect(jobs.getComfyUIJob(a.id, a2.job_id)?.prompt_id).toBeNull();
  expect(jobs.getComfyUIJob(a.id, a1.job_id)?.prompt_id).toBe('p-1');
  expect(jobs.getComfyUIJob(b.id, b1.job_id)?.prompt_id).toBe('p-2');
});
