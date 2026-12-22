import { createServer, type Server } from 'node:http';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A stand-in for the things the control agent controls: the inference server's
// launch config, the service managers, the container, and the health endpoint.
// The agent reaches them only through its configured endpoints, so a test can
// drive a real mode switch end to end on any machine instead of checking only a
// status snapshot.
//
// One active systemd unit is one file under `<dir>/active`, and the container's
// running state is one file in `<dir>`, which keeps the stubs below tiny.

const COMFY = 'comfyui';

/** The token every fixture writes, so a test never repeats a secret. */
export const FIXTURE_TOKEN = 'hardware-control-fixture-token-0123456789';

export interface ControlFixture {
  dir: string;
  statePath: string;
  tokenPath: string;
  /** Environment for the agent process. */
  env: () => Record<string, string>;
  /** The reserve currently written in the inference launch config. */
  reserve: () => number;
  comfyRunning: () => boolean;
  unitActive: (unit: string) => boolean;
  /** Every command the agent ran, one per line, in order. */
  calls: () => string[];
}

export interface ControlOptions {
  reserve?: number;
  comfy?: boolean;
  strata?: boolean;
  /** The Basalt engine unit, for hybrid and Basalt-only hosts. */
  basalt?: boolean;
  /** Spark units to mark active. */
  units?: string[];
}

export function writeControlFixture(dir: string, options: ControlOptions = {}): ControlFixture {
  fixtures.push(dir);
  const bin = join(dir, 'bin');
  const active = join(dir, 'active');
  mkdirSync(bin, { recursive: true });
  mkdirSync(active, { recursive: true });
  mkdirSync(join(dir, 'state'), { recursive: true });

  const configPath = join(dir, 'strata.json');
  writeFileSync(configPath, `${JSON.stringify(
    { args: ['--model', 'test', '--vram-reserve-mib', String(options.reserve ?? 65536)] }, null, 2,
  )}\n`);
  // The Basalt server config the pack modes rewrite. It names the Qwen pack
  // so a basalt host classifies as a basalt mode out of the box.
  const basaltConfigPath = join(dir, 'basalt_config.json');
  writeFileSync(basaltConfigPath, `${JSON.stringify(
    { models: [{ model: 'models/Qwen3.8-FN-Uncensored-NVFP4-DQ6_K.basalt', alias: 'qwen3.8-flash-next' }] }, null, 2,
  )}\n`);
  const tokenPath = join(dir, 'control.token');
  writeFileSync(tokenPath, `${FIXTURE_TOKEN}\n`, { mode: 0o600 });

  if (options.comfy) writeFileSync(join(dir, `${COMFY}.running`), '');
  for (const unit of [...(options.units ?? []), ...(options.strata ? ['strata.service'] : []), ...(options.basalt ? ['basalt.service'] : [])]) {
    writeFileSync(join(active, unit), '');
  }

  const calls = join(dir, 'calls.log');
  writeFileSync(join(bin, 'systemctl'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'if [ "$1" = "-n" ] || [ "$1" = "--user" ]; then shift; fi',
    'case "$1" in',
    '  is-active)',
    `    if [ -f "${active}/$2" ]; then echo active; exit 0; fi`,
    '    echo inactive; exit 3;;',
    '  stop)',
    `    rm -f "${active}/$2";;`,
    '  start|restart)',
    // The inference units declare Conflicts=, so starting one stops the other.
    `    rm -f "${active}"/*; touch "${active}/$2";;`,
    'esac',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  writeFileSync(join(bin, 'docker'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1" in',
    '  inspect)',
    `    if [ -f "${dir}/${COMFY}.running" ]; then echo true; else echo false; fi;;`,
    '  stop)',
    `    rm -f "${dir}/${COMFY}.running";;`,
    '  start)',
    `    touch "${dir}/${COMFY}.running";;`,
    'esac',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });

  const exists = (path: string) => {
    try { readFileSync(path); return true; } catch { return false; }
  };
  return {
    dir,
    statePath: join(dir, 'state', 'operation.json'),
    tokenPath,
    env: () => ({
      HARDWARE_CONTROL_STRATA_CONFIG: configPath,
      HARDWARE_CONTROL_BASALT_CONFIG: basaltConfigPath,
      HARDWARE_CONTROL_SYSTEMCTL: join(bin, 'systemctl'),
      HARDWARE_CONTROL_DOCKER: join(bin, 'docker'),
      // Modes-file steps invoke plain `systemctl`/`docker`; the stubs must
      // win PATH resolution for the step lines to reach the stand-in host.
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      // A stand-in service reloads immediately; the fleet default is much longer.
      HARDWARE_CONTROL_READY_TIMEOUT_SECONDS: '2',
    }),
    reserve: () => {
      const args = (JSON.parse(readFileSync(configPath, 'utf8').length ? readFileSync(configPath, 'utf8') : '{}').args ?? []) as string[];
      const at = args.indexOf('--vram-reserve-mib');
      return at < 0 ? Number.NaN : Number(args[at + 1]);
    },
    comfyRunning: () => exists(join(dir, `${COMFY}.running`)),
    unitActive: (unit) => exists(join(active, unit)),
    calls: () => {
      try { return readFileSync(calls, 'utf8').split('\n').filter((line) => line !== ''); }
      catch { return []; }
    },
  };
}

const fixtures: string[] = [];

/** Removes every fixture written by this module. Call it from `afterAll`. */
export function removeControlFixtures(): void {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
  fixtures.length = 0;
}

/** Serves the inference health endpoint the agent probes. `loaded` is consulted
 *  per request, so a test decides when the service "finishes" reloading. */
export async function startHealthServer(loaded: () => boolean): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((_request, response) => {
    response.end(JSON.stringify({ status: loaded() ? 'ok' : 'loading', loaded: loaded() }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/health`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
