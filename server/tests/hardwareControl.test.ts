import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getHardwareControlStatus, HardwareControlError, resetHardwareControlConfigForTests } from '../src/hardwareControl';

const TOKEN = 'a'.repeat(64);

interface FakeAgent {
  url: string;
  close(): Promise<void>;
  lastAuth: string | null;
  lastMode: string | null;
  lastLegacyMode: string | null;
}

// A minimal Connect-speaking control agent: it answers the two procedures with
// protojson and records the auth header and the requested contract mode.
async function listenControlAgent(handlers: {
  status: Record<string, unknown>;
  mode: () => { code: number; body: Record<string, unknown> };
}): Promise<FakeAgent> {
  const state: FakeAgent = {
    url: '', lastAuth: null, lastMode: null, lastLegacyMode: null,
    close: async () => {},
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      state.lastAuth = req.headers.authorization ?? null;
      res.setHeader('content-type', 'application/json');
      if (req.url?.endsWith('GetStatus')) {
        res.end(JSON.stringify(handlers.status));
        return;
      }
      try {
        const message = JSON.parse(body) as { modeId?: string; mode?: string };
        state.lastMode = message.modeId ?? null;
        state.lastLegacyMode = message.mode ?? null;
      } catch { state.lastMode = null; }
      const response = handlers.mode();
      res.statusCode = response.code;
      res.end(JSON.stringify(response.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing agent address');
  state.url = `http://127.0.0.1:${address.port}`;
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return state;
}

let directory: string;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hw-control-'));
  const tokenPath = path.join(directory, 'rebecca.token');
  fs.writeFileSync(tokenPath, TOKEN);
  vi.stubEnv('HARDWARE_CONTROL_CONFIG_FILE', path.join(directory, 'config.json'));
  resetHardwareControlConfigForTests();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetHardwareControlConfigForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});

function writeConfig(baseUrl: string): void {
  const tokenPath = path.join(directory, 'rebecca.token');
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({ control: {
    targets: [{ id: 'rebecca', baseUrl, tokenFile: tokenPath }],
  } }));
  resetHardwareControlConfigForTests();
}

const legacyStatus = {
  role: 'CONTROLLER_ROLE_REBECCA',
  observed: {
    mode: 'HARDWARE_MODE_STRATA_EXCLUSIVE', classification: 'MODE_CLASSIFICATION_SINGLE_PROFILE',
    ready: true, services: { strata: 'SERVICE_STATE_READY' },
  },
};

describe('Hardware Control proxy', () => {
  it('accepts agent-advertised new modes and sanitizes observed agent data', async () => {
    const agent = await listenControlAgent({
      status: {
        role: 'CONTROLLER_ROLE_REBECCA',
        observed: {
          modeId: 'strata',
          classification: 'MODE_CLASSIFICATION_SINGLE_PROFILE',
          ready: true,
          services: { strata: 'SERVICE_STATE_READY', comfyui: 'SERVICE_STATE_INACTIVE', '/etc/passwd': 'SERVICE_STATE_ACTIVE' },
        },
        modes: [
          { id: 'strata', label: 'Strata' },
          { id: 'basalt-comfyui', label: 'Hybrid' },
          { id: 'tensorfold', label: 'TensorFold' },
          { id: 'basalt', label: 'Basalt' },
          { id: 'future-profile', label: 'Future' },
        ],
        operation: { id: 'job-1', modeId: 'future-profile', state: 'OPERATION_STATE_PENDING', phase: 'applying' },
      },
      mode: () => ({ code: 200, body: { operation: { id: 'job-1', modeId: 'future-profile', state: 'OPERATION_STATE_PENDING' } } }),
    });
    try {
      writeConfig(agent.url);
      const status = await getHardwareControlStatus();
      expect(agent.lastAuth).toBe(`Bearer ${TOKEN}`);
      expect(status.targets[0]).toMatchObject({
        targetId: 'rebecca', observedMode: 'strata', ready: true,
        services: { strata: 'ready', comfyui: 'inactive' },
        operation: { id: 'job-1', mode: 'future-profile', state: 'pending' },
      });
      // Switch names are the compat layer's contract, not the browser's hardcoding.
      expect(status.targets[0].modes).toEqual([
        { id: 'strata', label: 'Strata', compactLabel: 'Strata' },
        { id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
        { id: 'tensorfold', label: 'TensorFold', compactLabel: 'TensorFold' },
        { id: 'basalt', label: 'Basalt', compactLabel: 'Basalt' },
        { id: 'future-profile', label: 'Future', compactLabel: 'Future' },
      ]);
      // Service keys outside the safe pattern are dropped, not surfaced.
      expect(JSON.stringify(status)).not.toContain('/etc/passwd');

    } finally {
      await agent.close();
    }
  });

  it('rejects public origins', async () => {
    writeConfig('https://example.com:443');
    await expect(getHardwareControlStatus()).rejects.toBeInstanceOf(HardwareControlError);
  });
});
