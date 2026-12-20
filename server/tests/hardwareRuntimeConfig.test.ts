import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readHardwareConfigSection } from '../src/hardwareRuntimeConfig';

let directory: string;

function write(payload: unknown): void {
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify(payload));
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-hw-config-'));
  vi.stubEnv('HARDWARE_CONTROL_CONFIG_FILE', path.join(directory, 'config.json'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('merged hardware runtime configuration', () => {
  it('reads each section independently and disables both when absent', () => {
    expect(readHardwareConfigSection('monitor')).toBeNull();
    write({ control: { targets: [] } });
    expect(readHardwareConfigSection('control')).toEqual({ targets: [] });
    expect(readHardwareConfigSection('monitor')).toBeNull();
  });

  it('fails on the retired single-capability shape instead of disabling silently', () => {
    write({ groups: [], targets: [] });
    expect(() => readHardwareConfigSection('monitor')).toThrow(/monitor\/control sections/);
    expect(() => readHardwareConfigSection('control')).toThrow(/monitor\/control sections/);
  });
});
