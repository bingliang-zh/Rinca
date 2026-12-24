'use strict';
const { spawn } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const pnpm = (name, ...args) => ({ name, command: 'pnpm', args });
const workspace = (...args) => [...args, '-r', '--workspace-concurrency=1', 'test'];
const lint = pnpm('Lint', 'lint');
const compile = pnpm('Compile and contracts', 'test:compile');
const aiReview = pnpm('Storybook AI review', 'test:sb:ai');
const fleetBrowser = pnpm('Storybook browser regression', 'test:sb:browser');
const dockerE2E = pnpm('Docker E2E', 'test:e2e:container');
const codex = pnpm('Platform: Codex', 'test:platform', 'codex');
const containers = pnpm('Docker E2E + Platform: Codex', 'test:e2e:container', '--config', 'vitest.containers.config.ts');

const plans = {
  quick: [
    lint,
    compile,
    pnpm('Fast workspace suites', ...workspace('--filter', '@hub/agent-contract', '--filter', 'agent-workspace-mock', '--filter', '@hub/pi-agent', '--filter', '@hub/admin')),
  ],
  all: [
    lint,
    compile,
    pnpm('Unit: workspace', 'test:unit:workspace'),
    pnpm('Unit: root scripts', 'test:unit:scripts'),
    pnpm('Unit: Go', 'test:unit:go'),
    pnpm('Deployment: engine installer', 'test:deploy:engine'),
    pnpm('Unit: engine-compat', 'test:unit:engine-compat'),
    pnpm('Storybook pixel regression', 'test:sb:ui'),
    aiReview,
    fleetBrowser,
    pnpm('Admin browser regression', 'test:sb:admin'),
    pnpm('Server integration', 'test:integration'),
    pnpm('Platform: Codex runtime', 'test:platform', 'codex', '--runtime'),
    dockerE2E,
    codex,
    pnpm('Deployment: scripts', 'test:deploy:scripts'),
    pnpm('Deployment: network mode', 'test:deploy:network'),
    pnpm('Device E2E: engine', 'test:e2e:devices:engine'),
    pnpm('Device E2E: fleet', 'test:e2e:devices:fleet'),
    pnpm('Platform: Fleet smoke', 'test:platform:fleet-smoke'),
  ],
};

// Existing --only invocations are public entry points, not extra suites.
const aliases = new Map([
  ['Unit: engine-daemon installer', 'Deployment: engine installer'],
  ['Real-boundary integration', 'Server integration'],
  ['Real-device matrix', 'Platform: Fleet smoke'],
  ['Deployment: engine devices', 'Device E2E: engine'],
  ['Deployment: fleet devices', 'Device E2E: fleet'],
]);
const isDeviceGroup = args => args[0].startsWith('test:e2e:devices:');

// Keep both categories selectable while sharing a single Vitest run and Hub
// image when both are requested. Use the same order in failure summaries.
function batches(suites) {
  if (!suites.includes(dockerE2E) || !suites.includes(codex)) return suites;
  return suites.filter(s => s !== codex).map(s => s === dockerE2E ? containers : s);
}

const elapsed = start => `${((performance.now() - start) / 1000).toFixed(1)}s`;

function executeSuite(command, args, { signal, engineDir }) {
  return new Promise(resolve => {
    // pnpm launches a shell and potentially more processes. Signal the whole
    // suite on POSIX, not just pnpm; otherwise servers can survive Ctrl-C.
    const detached = process.platform !== 'win32';
    const env = engineDir ? { ...process.env, COMPAT_LAB_ENGINE_DIR: engineDir } : process.env;
    const child = spawn(command, args, { detached, env, stdio: ['ignore', 'inherit', 'inherit'] });
    let error;
    const interrupt = () => {
      if (!child.pid) return;
      try {
        process.kill(detached ? -child.pid : child.pid, signal.reason);
      } catch (cause) {
        if (cause.code !== 'ESRCH') console.error(`Could not interrupt ${command} ${args.join(' ')}: ${cause.message}`);
      }
    };
    signal.addEventListener('abort', interrupt, { once: true });
    child.on('error', cause => { error = cause; });
    child.once('close', (status, signalName) => {
      signal.removeEventListener('abort', interrupt);
      resolve({ status, signal: signalName, error });
    });
  });
}

async function runSuites(mode, { execute = executeSuite, log = console.log, controller = new AbortController(), only } = {}) {
  if (!Object.hasOwn(plans, mode)) {
    log('Usage: node scripts/test-suites.cjs quick|all [--only "Suite;Name"]');
    return 2;
  }
  // CI shards run a named subset of the all-plan; an unknown name is a typo
  // and must fail closed rather than silently shrink the gate.
  let selected = plans[mode];
  if (only !== undefined) {
    if (mode !== 'all') {
      log('--only is only valid for the all plan');
      return 2;
    }
    const wanted = String(only).split(/[;,]/)
      .map(name => name.trim()).filter(Boolean)
      .map(name => aliases.get(name) ?? name);
    if (!wanted.length) {
      log('--only requires at least one suite name');
      return 2;
    }
    const known = new Set(plans.all.map(suite => suite.name));
    const unknown = wanted.filter(name => !known.has(name));
    if (unknown.length) {
      log(`--only names unknown suites: ${unknown.join(', ')}`);
      return 2;
    }
    selected = plans.all.filter(suite => wanted.includes(suite.name));
  }
  const started = performance.now();
  const { signal } = controller;
  const failures = new Set();
  // The device suites run serially. Scope their binary to this queue, not the checkout.
  async function runQueue(suites, label) {
    const dir = suites.some(s => isDeviceGroup(s.args))
      ? mkdtempSync(join(tmpdir(), 'rinca-engine-test-')) : undefined;
    try { await runSerial(batches(suites), label, dir); }
    finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
  }
  async function runSerial(suites, label, dir) {
    const queueStarted = performance.now();
    for (const { name, command, args } of suites) {
      if (signal.aborted) break;
      log(`\n[test:${mode}] ${name}`);
      const start = performance.now();
      const engineDir = isDeviceGroup(args) ? dir : undefined;
      const result = await execute(command, args, { signal, engineDir });
      if (result.signal === 'SIGINT' || result.status === 130) controller.abort('SIGINT');
      if (result.signal === 'SIGTERM' || result.status === 143) controller.abort('SIGTERM');
      if (signal.aborted) {
        log(`[STOP] ${name} (${elapsed(start)}): ${signal.reason}`);
        break;
      }
      if (result.status === 0) {
        log(`[PASS] ${name} (${elapsed(start)})`);
        continue;
      }
      failures.add(name);
      log(`[FAIL] ${name} (${elapsed(start)}): ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`);
      if (mode === 'quick') break;
    }
    if (label) log(`[test:${mode}] ${label} wall time: ${elapsed(queueStarted)}`);
  }

  if (mode === 'all' && !only) {
    await Promise.all([
      runQueue(plans.all.filter(suite => suite !== aiReview && suite !== fleetBrowser), 'Main queue'),
      runQueue([aiReview], 'AI queue'),
    ]);
    // The host Fleet suite also starts Storybook in this checkout; don't have
    // two local Storybook servers writing the same Vite dependency cache.
    await runQueue([fleetBrowser]);
    log(`[test:${mode}] Total wall time: ${elapsed(started)}`);
  } else if (mode === 'all') {
    // A CI shard: the AI review gets its own sequential queue (it starts a
    // Storybook server), but never contends with the other shards' servers.
    if (selected.some(suite => suite !== aiReview)) await runQueue(selected.filter(suite => suite !== aiReview));
    if (selected.includes(aiReview)) await runQueue([aiReview]);
    log(`[test:${mode}] Total wall time: ${elapsed(started)}`);
  } else await runQueue(plans.quick);
  if (signal.aborted) {
    log(`\n[test:${mode}] Interrupted (${signal.reason}).`);
    return signal.reason === 'SIGINT' ? 130 : 143;
  }
  if (failures.size) {
    const ordered = batches(selected).map(s => s.name).filter(name => failures.has(name));
    log(`\n[test:${mode}] Failed: ${ordered.join('; ')}`);
  } else log(`\n[test:${mode}] All suites passed.`);
  return failures.size ? 1 : 0;
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const onlyIndex = argv.indexOf('--only');
  const only = onlyIndex === -1 ? undefined : (argv[onlyIndex + 1] ?? '');
  const controller = new AbortController();
  const interrupt = () => controller.abort('SIGINT');
  const terminate = () => controller.abort('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  runSuites(argv[0], { controller, only }).then(status => {
    process.exitCode = status;
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  });
}
module.exports = { plans, runSuites };
