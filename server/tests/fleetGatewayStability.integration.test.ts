import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';
import { paths } from '../src/paths';

const execFileAsync = promisify(execFile);

let buildDir = '';
let binPath = '';

beforeAll(async () => {
  const repoRoot = resolve(__dirname, '../..');
  buildDir = mkdtempSync(join(tmpdir(), 'fleet-go-bin-'));
  binPath = join(buildDir, 'hub-fleet-gateway');
  await execFileAsync('go', ['build', '-o', binPath, './cmd/hub-fleet-gateway'], {
    cwd: repoRoot,
  });
}, 180_000);

afterAll(() => {
  if (buildDir) rmSync(buildDir, { recursive: true, force: true });
});

function writeTranscript(sessionsRoot: string, id: string, messageCount: number): void {
  const dir = join(sessionsRoot, '--tmp--');
  mkdirSync(dir, { recursive: true });
  const lines = [
    JSON.stringify({ type: 'session', id, cwd: '/tmp', timestamp: '2026-12-28T00:00:00.000Z', version: 3 }),
  ];
  for (let i = 0; i < messageCount; i++) {
    lines.push(JSON.stringify({ type: 'message', message: { role: 'user', content: `msg-${i}`, timestamp: 1798416000000 + i * 1000 } }));
  }
  writeFileSync(join(dir, `2026-12-28T00-00-00_${id}.jsonl`), `${lines.join('\n')}\n`);
}

it('connects the real Go hub-fleet-gateway to Node Hub, serves cached sessions, and reconnects promptly after a drop', async () => {
  vi.resetModules();
  const workDir = mkdtempSync(join(tmpdir(), 'fleet-go-hub-it-'));
  const dataDir = join(workDir, 'hub-data');
  const gatewayHome = join(workDir, 'gateway-home');
  const piAgentDir = join(workDir, 'pi-agent');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(gatewayHome, { recursive: true });
  mkdirSync(join(piAgentDir, 'sessions'), { recursive: true });

  writeTranscript(join(piAgentDir, 'sessions'), 'sess-alpha', 2);

  vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dataDir);
  writeFileSync(join(dataDir, 'credentials.json'), JSON.stringify({
    adminUsername: 'admin',
    adminPasswordHash: hashPassword('pw'),
    sessionEpoch: 1,
  }));
  new DatabaseSync(join(dataDir, 'hub.db')).close();

  const db = await import('../src/db');
  const server = (await import('../src/server')).createRuntimeServer();
  const { createKey } = await import('../src/auth');
  const { closeFleetWebSockets } = await import('../src/fleetWebsocket');
  const { confirmFleetDevice } = await import('./helpers/confirmFleetDevice');

  let child: ChildProcess | null = null;
  try {
    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const key = createKey('gateway-it').key;
    const headers = { authorization: `Bearer ${key}` };

    const mint = await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers });
    const { token: enrollmentToken } = await mint.json();
    const metadata = { hostname: 'go-it-gateway', platform: 'Linux' };
    const staged = await fetch(`${base}${paths.fleet.enroll}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${enrollmentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(metadata),
    });
    expect(staged.status).toBe(200);
    const { device_token: deviceToken } = await staged.json();
    expect((await confirmFleetDevice(base, deviceToken, metadata)).status).toBe(204);

    writeFileSync(join(gatewayHome, 'config.json'), JSON.stringify({
      version: 1,
      defaultWorkingDirectory: '/tmp',
      hubs: [{ url: base }],
    }));
    writeFileSync(join(gatewayHome, 'credentials.json'), JSON.stringify({
      version: 1,
      hubs: { [base]: { deviceToken } },
    }), { mode: 0o600 });

    child = spawn(binPath, ['run'], {
      env: { ...process.env, HUB_FLEET_GATEWAY_HOME: gatewayHome, PI_CODING_AGENT_DIR: piAgentDir },
      stdio: 'pipe',
    });

    let deviceId = '';
    await vi.waitFor(async () => {
      const res = await fetch(`${base}/api/fleet/devices`, { headers });
      const body = await res.json();
      expect(body.devices?.length).toBe(1);
      expect(body.devices[0].online).toBe(true);
      deviceId = body.devices[0].id;
    }, { timeout: 10_000, interval: 100 });

    const sessionsUrl = base + paths.fleet.devicesByIdSessions.replace(':id', deviceId);
    const firstList = await fetch(sessionsUrl, { headers });
    expect(firstList.status).toBe(200);
    const firstBody = await firstList.json();
    expect(firstBody.sessions.map((s: { id: string }) => s.id)).toEqual(['sess-alpha']);

    writeTranscript(join(piAgentDir, 'sessions'), 'sess-beta', 1);
    const secondList = await fetch(sessionsUrl, { headers });
    expect(secondList.status).toBe(200);
    const secondBody = await secondList.json();
    expect(new Set(secondBody.sessions.map((s: { id: string }) => s.id))).toEqual(new Set(['sess-alpha', 'sess-beta']));

    closeFleetWebSockets();
    await vi.waitFor(async () => {
      const res = await fetch(sessionsUrl, { headers });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.sessions.length).toBe(2);
    }, { timeout: 6_000, interval: 150 });
  } finally {
    if (child && !child.killed) {
      child.kill('SIGTERM');
      await new Promise<void>(r => {
        child!.once('exit', () => r());
        setTimeout(() => { child!.kill('SIGKILL'); r(); }, 2000);
      });
    }
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    db.closeDbForTests();
    vi.unstubAllEnvs();
    rmSync(workDir, { recursive: true, force: true });
  }
}, 60_000);
