import * as fs from 'node:fs';

// One runtime file configures both hardware capabilities. Telemetry topology
// and control origins describe the same fleet, so they cannot be kept in two
// directories that drift apart. Each section is optional on its own.
const CONFIG_PATH = '/run/hardware-control/config.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The merged file replaced two per-capability files whose sections sat at the
// top level. Treating a stale file as "section absent" would silently drop a
// whole capability, so the retired shape fails loudly instead.
function assertMergedShape(input: Record<string, unknown>): void {
  if (Array.isArray(input.groups) || Array.isArray(input.targets)) {
    throw new Error('hardware configuration must use monitor/control sections');
  }
}

export function hardwareConfigPath(): string {
  return process.env.HARDWARE_CONTROL_CONFIG_FILE?.trim() || CONFIG_PATH;
}

export function readHardwareConfigSection(section: 'monitor' | 'control'): Record<string, unknown> | null {
  const path = hardwareConfigPath();
  if (!fs.existsSync(path)) return null;
  let input: unknown;
  try {
    input = JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    throw new Error('hardware configuration could not be read');
  }
  if (!isRecord(input)) throw new Error('hardware configuration must be an object');
  assertMergedShape(input);
  const value = input[section];
  if (value === undefined) return null;
  if (!isRecord(value)) throw new Error(`hardware ${section} section must be an object`);
  return value;
}
