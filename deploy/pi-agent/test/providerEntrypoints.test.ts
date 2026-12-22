/**
 * Entrypoint-level validation of PI_SEARCH_PROVIDER selection.
 *
 * The TypeScript dispatch is covered by config/policy/server tests; what
 * those tests cannot see is the shell layer that decides WHICH baked
 * pi-web-access config lands in the writable agent dir, and whether the
 * bundle supervisor skips launching SearXNG when it is not the selected
 * provider. These tests run the real scripts under `sh` with injected
 * paths, so a mis-wired case statement or a supervisor that always launches
 * granian fails CI instead of first failing on sailor at 3 a.m.
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const piAgentEntrypoint = join(here, '..', 'docker-entrypoint.sh');
const bundleEntrypoint = join(here, '..', '..', 'searxng', 'docker-entrypoint-bundle.sh');

function makeBakedDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pi-agent-baked-'));
  writeFileSync(join(dir, 'web-search.searxng.json'), '{"provider":"searxng"}\n');
  writeFileSync(join(dir, 'web-search.exa.json'), '{"provider":"exa"}\n');
  return dir;
}

function runPiAgentEntrypoint(env: Record<string, string>): { out: string; agentDir: string } {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-agent-dir-'));
  const out = execFileSync('/bin/sh', [piAgentEntrypoint, 'true'], {
    env: { PATH: '/bin:/usr/bin', PI_CODING_AGENT_DIR: agentDir, ...env },
    encoding: 'utf8',
  });
  return { out, agentDir };
}

describe('pi-agent docker-entrypoint.sh provider selection', () => {
  it('defaults to the searxng baked config', () => {
    const { agentDir } = runPiAgentEntrypoint({ PI_AGENT_BAKED_CONFIG_DIR: makeBakedDir() });
    expect(JSON.parse(readFileSync(join(agentDir, 'web-search.json'), 'utf8')).provider).toBe('searxng');
  });

  it('materializes the exa baked config when PI_SEARCH_PROVIDER=exa', () => {
    const { out, agentDir } = runPiAgentEntrypoint({
      PI_AGENT_BAKED_CONFIG_DIR: makeBakedDir(),
      PI_SEARCH_PROVIDER: 'exa',
    });
    expect(JSON.parse(readFileSync(join(agentDir, 'web-search.json'), 'utf8')).provider).toBe('exa');
    expect(out).toContain('exa web-search.json');
  });

  it('falls back to searxng for an unknown provider value (bridge fails fast on its own)', () => {
    const { agentDir } = runPiAgentEntrypoint({
      PI_AGENT_BAKED_CONFIG_DIR: makeBakedDir(),
      PI_SEARCH_PROVIDER: 'brave',
    });
    expect(JSON.parse(readFileSync(join(agentDir, 'web-search.json'), 'utf8')).provider).toBe('searxng');
  });

  it('never overwrites an operator-provided web-search.json', () => {
    const bakedDir = makeBakedDir();
    const agentDir = mkdtempSync(join(tmpdir(), 'pi-agent-dir-'));
    writeFileSync(join(agentDir, 'web-search.json'), '{"provider":"operator"}\n');
    execFileSync('/bin/sh', [piAgentEntrypoint, 'true'], {
      env: { PATH: '/bin:/usr/bin', PI_CODING_AGENT_DIR: agentDir, PI_AGENT_BAKED_CONFIG_DIR: bakedDir, PI_SEARCH_PROVIDER: 'exa' },
      encoding: 'utf8',
    });
    expect(JSON.parse(readFileSync(join(agentDir, 'web-search.json'), 'utf8')).provider).toBe('operator');
  });

  it('execs the real command after materializing', () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'pi-agent-exec-')), 'ran');
    const script = join(dirname(marker), 'touch.sh');
    writeFileSync(script, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(script, 0o755);
    execFileSync('/bin/sh', [piAgentEntrypoint, script], {
      env: { PATH: '/bin:/usr/bin', PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), 'pi-agent-dir-')), PI_AGENT_BAKED_CONFIG_DIR: makeBakedDir() },
      encoding: 'utf8',
    });
    expect(existsSync(marker)).toBe(true);
  });
});

/**
 * Bundle supervisor: run the real script under sh with stub binaries so the
 * SEARXNG-launch decision is observable. The final `exec
 * /usr/local/bin/docker-entrypoint.sh` target does not exist on test hosts;
 * the script exits nonzero AFTER its decisions are logged, which is exactly
 * the window these tests assert on.
 */
function runBundleEntrypoint(env: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'bundle-'));
  // Stub wget so the SearXNG readiness wait answers instantly. The granian
  // launcher itself runs via the absolute /usr/sbin/chpst, which is absent
  // off-image: its background subshell simply fails, while the launch
  // DECISION (the log line under test) is emitted beforehand.
  const wget = join(dir, 'wget');
  writeFileSync(wget, '#!/bin/sh\nexit 0\n');
  chmodSync(wget, 0o755);
  const bin = { PATH: `${dir}:${process.env.PATH ?? ''}` };
  try {
    return execFileSync('/bin/sh', [bundleEntrypoint, 'true'], {
      env: { ...bin, HOME: dir, TMPDIR: dir, AI_PROXY_HUB_BUNDLE_UID: String(process.getuid?.() ?? 1000), ...env },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    // exec of the Hub entrypoint fails off-image; stdout before that still holds.
    return (err as { stdout?: string }).stdout ?? '';
  }
}

describe('bundle docker-entrypoint-bundle.sh provider selection', () => {
  it('skips launching SearXNG when PI_SEARCH_PROVIDER=exa', () => {
    const out = runBundleEntrypoint({ PI_SEARCH_PROVIDER: 'exa' });
    expect(out).toContain('skipping bundled SearXNG');
    expect(out).not.toContain('starting SearXNG');
  });

  it('still launches SearXNG by default (unset provider keeps historical behavior)', () => {
    const out = runBundleEntrypoint({});
    expect(out).toContain('starting SearXNG');
    expect(out).not.toContain('skipping bundled SearXNG');
  });

  it('still launches SearXNG when the provider is explicitly searxng', () => {
    const out = runBundleEntrypoint({ PI_SEARCH_PROVIDER: 'searxng' });
    expect(out).toContain('starting SearXNG');
  });
});
