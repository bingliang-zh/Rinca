'use strict';
const { spawn } = require('node:child_process');

const pnpm = (name, ...args) => ({ name, command: 'pnpm', args });
const workspace = (...args) => [...args, '-r', '--workspace-concurrency=1', 'test'];
const lint = pnpm('Lint', 'lint');
const compile = pnpm('Compile and contracts', 'test:compile');
const aiReview = pnpm('Storybook AI review', 'test:sb:ai');
const fleetBrowser = pnpm('Storybook browser regression', 'test:sb:browser');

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
    pnpm('Unit: engine-daemon installer', 'test:unit:engine-daemon'),
    pnpm('Unit: engine-compat', 'test:unit:engine-compat'),
    pnpm('Storybook pixel regression', 'test:sb:ui'),
    aiReview,
    fleetBrowser,
    pnpm('Admin browser regression', 'test:sb:admin'),
    pnpm('Real-boundary integration', 'test:e2e:integration'),
    pnpm('Docker E2E', 'test:e2e:container'),
    pnpm('Deployment: scripts', 'test:e2e:deploy:scripts'),
    pnpm('Deployment: engine devices', 'test:e2e:deploy:engine-device'),
    pnpm('Deployment: fleet devices', 'test:e2e:deploy:fleet-device'),
    pnpm('Real-device matrix', 'test:e2e:irl'),
  ],
};

const elapsed = start => `${((performance.now() - start) / 1000).toFixed(1)}s`;

function executeSuite(command, args, { signal }) {
  return new Promise(resolve => {
    // pnpm launches a shell and potentially more processes. Signal the whole
    // suite on POSIX, not just pnpm; otherwise servers can survive Ctrl-C.
    const detached = process.platform !== 'win32';
    const child = spawn(command, args, { detached, stdio: ['ignore', 'inherit', 'inherit'] });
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

async function runSuites(mode, { execute = executeSuite, log = console.log, controller = new AbortController() } = {}) {
  if (!Object.hasOwn(plans, mode)) {
    log('Usage: node scripts/test-suites.cjs quick|all');
    return 2;
  }
  const started = performance.now();
  const { signal } = controller;
  const failures = new Set();
  async function runQueue(suites, label) {
    const queueStarted = performance.now();
    for (const { name, command, args } of suites) {
      if (signal.aborted) break;
      log(`\n[test:${mode}] ${name}`);
      const start = performance.now();
      const result = await execute(command, args, { signal });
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

  if (mode === 'all') {
    await Promise.all([
      runQueue(plans.all.filter(suite => suite !== aiReview && suite !== fleetBrowser), 'Main queue'),
      runQueue([aiReview], 'AI queue'),
    ]);
    // The host Fleet suite also starts Storybook in this checkout; don't have
    // two local Storybook servers writing the same Vite dependency cache.
    await runQueue([fleetBrowser]);
    log(`[test:${mode}] Total wall time: ${elapsed(started)}`);
  } else await runQueue(plans.quick);
  if (signal.aborted) {
    log(`\n[test:${mode}] Interrupted (${signal.reason}).`);
    return signal.reason === 'SIGINT' ? 130 : 143;
  }
  if (failures.size) {
    const ordered = plans[mode].map(suite => suite.name).filter(name => failures.has(name));
    log(`\n[test:${mode}] Failed: ${ordered.join('; ')}`);
  } else log(`\n[test:${mode}] All suites passed.`);
  return failures.size ? 1 : 0;
}

if (require.main === module) {
  const controller = new AbortController();
  const interrupt = () => controller.abort('SIGINT');
  const terminate = () => controller.abort('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  runSuites(process.argv[2], { controller }).then(status => {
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
