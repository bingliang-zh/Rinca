'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plans, runSuites } = require('./test-suites.cjs');

// The deploy tier's named groups (spec 63 mode matrix): every suite listed
// here must exist, carry the wall-clock budget, and be reached by exactly one
// group script. This is the watchdog against the failure mode spec 63 calls
// out — a suite that no package.json script reaches does not count as shipped.
const deployGroups = {
  'test:e2e:deploy:engine-device': [
    'engine-auth-on.test.sh',
    'engine-auth-off.test.sh',
    'engine-daemon-tailnet.test.sh',
  ],
  'test:e2e:deploy:fleet-device': [
    'fleet-device-auth-on.test.sh',
    'fleet-device-auth-off.test.sh',
  ],
};

const ok = { status: 0 };

async function run(mode, statuses = {}) {
  const calls = [], logs = [];
  const result = await runSuites(mode, {
    execute: (_command, args) => {
      calls.push(args);
      return statuses[args[0]] ?? ok;
    },
    log: line => logs.push(line),
  });
  return { calls, result, logs };
}

test('quick runs lint, compile, and a scoped workspace subset and stops after a failure', async () => {
  const success = await run('quick');
  assert.equal(success.result, 0);
  const args = success.calls.at(-1);
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--filter'), [
    '@hub/agent-contract', 'agent-workspace-mock', '@hub/pi-agent', '@hub/admin',
  ]);
  assert.equal((await run('quick', { lint: { status: 1 } })).calls.length, 1);
});

test('all covers every tier and reports failures from both queues', async () => {
  const { calls, result, logs } = await run('all', {
    lint: { status: 1 }, 'test:sb:ai': { error: new Error('spawn failed') },
  });
  assert.equal(result, 1);
  assert.equal(calls.length, plans.all.length);
  assert.deepEqual(calls.map(args => args[0]).sort(), plans.all.map(suite => suite.args[0]).sort());
  assert.match(logs.join('\n'), /Failed:.*Lint.*Storybook AI review/);
  assert.match(logs.join('\n'), /Total wall time: [\d.]+s/);
  for (const command of ['test:compile', 'test:unit:workspace', 'test:unit:go', 'test:sb:ui', 'test:sb:ai',
    'test:sb:browser', 'test:sb:admin', 'test:e2e:integration', 'test:e2e:container',
    'test:e2e:deploy:scripts', 'test:e2e:deploy:engine-device', 'test:e2e:deploy:fleet-device',
    'test:e2e:irl']) {
    assert.ok(calls.some(args => args.includes(command)), command);
  }
});

test('all overlaps AI review with one main suite at a time, then runs Fleet browser', async () => {
  const review = Promise.withResolvers();
  const pixel = Promise.withResolvers();
  const pixelStarted = Promise.withResolvers();
  const mainFinished = Promise.withResolvers();
  let reviewStarted = false;
  const calls = [];
  const running = runSuites('all', {
    execute: (_command, [suite]) => {
      calls.push(suite);
      if (suite === 'test:sb:ai') { reviewStarted = true; return review.promise; }
      if (suite === 'test:sb:ui') { pixelStarted.resolve(); return pixel.promise; }
      return ok;
    },
    log: line => { if (line.startsWith('[PASS] Deployment: scripts')) mainFinished.resolve(); },
  });
  await pixelStarted.promise;
  assert.equal(reviewStarted, true);
  assert.equal(calls.includes('test:e2e:container'), false);
  pixel.resolve(ok);
  await mainFinished.promise;
  assert.equal(calls.includes('test:e2e:container'), true);
  assert.equal(calls.includes('test:sb:browser'), false);
  review.resolve(ok);
  assert.equal(await running, 0);
  assert.equal(calls.at(-1), 'test:sb:browser');
});

test('an interruption in one queue cancels the other and prevents later launches', async () => {
  const calls = [], cancelled = [];
  const result = await runSuites('all', {
    execute: (_command, [suite], { signal }) => {
      calls.push(suite);
      if (suite === 'test:sb:ai') return { status: 130 };
      return new Promise(resolve => signal.addEventListener('abort', () => {
        cancelled.push(signal.reason);
        resolve({ signal: signal.reason });
      }, { once: true }));
    },
    log: () => {},
  });
  assert.deepEqual(calls.sort(), ['lint', 'test:sb:ai']);
  assert.deepEqual(cancelled, ['SIGINT']);
  assert.equal(result, 130);
});

test('an interrupted quick suite stops the plan', async () => {
  const { calls, result } = await run('quick', { lint: { signal: 'SIGTERM' } });
  assert.deepEqual(calls, [['lint']]);
  assert.equal(result, 143);
});

test('the deploy tier reaches every mode-matrix suite through exactly one named group', () => {
  const testsDir = path.join(__dirname, '..', 'deploy', 'tests');
  const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).scripts;
  const reachable = new Set();
  for (const [group, suites] of Object.entries(deployGroups)) {
    const command = scripts[group];
    assert.ok(command, `package.json must define the ${group} script`);
    for (const suite of suites) {
      const file = path.join(testsDir, suite);
      assert.ok(fs.existsSync(file), `deploy/tests/${suite} must exist`);
      assert.ok(command.includes(`bash deploy/tests/${suite}`), `${group} must run deploy/tests/${suite}`);
      // Spec 63: the five-minute wall-clock budget is a first-class assertion.
      assert.match(fs.readFileSync(file, 'utf8'), /wall_clock_limit=300/, `${suite} must cap its wall clock at 300s`);
      assert.ok(!reachable.has(suite), `${suite} is wired into more than one deploy group`);
      reachable.add(suite);
    }
  }
  // The umbrella keeps existing invocations working: it runs the
  // deployment-script group plus both device groups.
  for (const group of ['test:e2e:deploy:scripts', ...Object.keys(deployGroups)]) {
    assert.ok(scripts['test:e2e:deploy'].includes(`pnpm run ${group}`), `test:e2e:deploy must run ${group}`);
  }
});

test('CI and the manual-only AI review cover the full plan exactly once', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8');
  const suites = [...workflow.matchAll(/^\s+suites: '([^']+)'$/gm)].flatMap(([, names]) => names.split(';'));
  // The nightly e2e lab job carries its suites inline in the test:ci --only.
  const e2eOnly = workflow.match(/run: pnpm test:ci --only '([^']+)'/)?.[1];
  assert.ok(e2eOnly, 'test (e2e) job must run its suites via test:ci --only');
  suites.push(...e2eOnly.split(';'));
  assert.doesNotMatch(workflow, /ai-review|Storybook AI review|STORYBOOK_AI_/);
  const ai = fs.readFileSync(path.join(__dirname, '../.github/workflows/ai-review.yml'), 'utf8');
  assert.match(ai, /^on:\s*\n  workflow_dispatch:\s*\n\S/m);
  assert.match(ai, /name: test \(ai-review\)/);
  assert.match(ai, /run: pnpm test:ci --only 'Storybook AI review'/);
  assert.doesNotMatch(ai, /continue-on-error/);
  suites.push('Storybook AI review');
  const native = plans.all.find(suite => suite.name === 'Real-device matrix');
  assert.equal(native?.command, 'pnpm');
  assert.deepEqual(native?.args, ['test:e2e:irl']);
  assert.match(workflow, /- name: Real-device matrix\n(?:[^\n]*\n)*?        run: pnpm test:e2e:irl\n/);
  assert.deepEqual([...suites, native.name].sort(), plans.all.map(suite => suite.name).sort());
});

test('Fleet checks expose stable per-platform names for branch protection', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8');
  const native = workflow.split('\n  fleet-native:\n')[1]?.split('\n  # Plan B')[0];
  assert.match(native, /name: test \(e2e-irl-\$\{\{ matrix.os \}\}-fleet\)/);
  assert.deepEqual([...native.matchAll(/- os: (\w+)\n\s+runner: ([\w.-]+)/g)].map(m => m.slice(1)),
    [['macos', 'macos-latest'], ['windows', 'windows-2025']]);
  const linux = workflow.split('\n  linux-onboarding:\n')[1]?.split('\n  # Plan B')[0];
  assert.match(linux, /name: test \(e2e-irl-linux-\$\{\{ matrix.check \}\}\)/);
  assert.match(linux, /runs-on: ubuntu-24.04/);
  assert.deepEqual([...linux.matchAll(/surface: (\w+), mode: '(\w+)', check: ([\w-]+)/g)].map(m => m.slice(1)), [
    ['engine', 'off', 'engine-off'], ['engine', 'on', 'engine-on'], ['fleet', 'off', 'fleet'], ['fleet', 'on', 'fleet-on'],
  ]);
  assert.match(linux, /run\.sh "\$SURFACE" "\$AUTH_MODE" native/);
  assert.match(linux, /if-no-files-found: error/);
  assert.match(native, /if-no-files-found: error/);
  // The native runtime must not depend on compiling Buf's Go plugins on Windows.
  assert.match(native, /pnpm --filter @hub\/server exec tsc\n/);
  assert.doesNotMatch(native, /pnpm --filter @hub\/server build/);
  assert.match(workflow, /name: build \(e2e-irl-fleet\)/);
  assert.match(workflow, /name: test \(e2e-irl-windows-device\)/);
  assert.doesNotMatch(workflow, /device-enrollment-gate:/);
});

test('the secret audit gates PRs incrementally and audits full history off the PR path', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8');
  const audit = workflow.split(/\n  secret-audit:/)[1]?.split(/\n  [a-z]/)[0] ?? '';
  // One job keeps the protect-main check name stable; the scope is chosen
  // from the event, never from a hardcoded string in a shard.
  assert.match(audit, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(audit, /if \[\[ "\$EVENT_NAME" == pull_request \]\]/);
  // A pull request scans only the commits it introduces against its base.
  assert.match(audit, /log_opts="origin\/\$\{BASE_REF\}\.\.HEAD"/);
  // Every other trigger (schedule, main push, dispatch) audits every ref.
  assert.match(audit, /log_opts='--all'/);
  assert.match(audit, /git \/repo --log-opts="\$log_opts"/);
  // Both scopes stay on the pinned scanner image with the same redacted
  // report, so the nightly evidence shape matches the gate's.
  assert.match(audit, /ghcr\.io\/gitleaks\/gitleaks:v8\.30\.1/);
});

test('CI engine onboarding keeps both uninterrupted and interrupted auth-on scenarios', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8')).scripts;
  const engine = scripts['test:e2e:deploy:engine-device'];
  for (const scenario of ['fresh', 'resume']) assert.ok(engine.includes(`engine-auth-on.test.sh ${scenario}`));
});

test('CI installs Playwright OS packages once per browser runner, including Docker E2E', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/ci.yml'), 'utf8');
  const browser = workflow.match(/- name: Install Playwright browsers\n([\s\S]*?)(?=^      (?:#|-) |$(?![\s\S]))/m)?.[1];
  assert.ok(browser);
  // The browser apt step belongs to the storybook shard; the Docker E2E lab
  // moved to the nightly test (e2e) job with its own browser install.
  assert.match(browser, /matrix\.shard\.name == 'storybook'/);
  assert.doesNotMatch(browser, /matrix\.shard\.name == 'ai-review'/);
  const e2eJob = workflow.split(/\n  test-e2e-lab:/)[1]?.split(/\n  [a-z]/)[0] ?? '';
  assert.match(e2eJob, /name: test \(e2e\)/);
  assert.match(e2eJob, /if: \$\{\{ github\.event_name != 'pull_request'/);
  assert.match(e2eJob, /pnpm --filter @hub\/e2e exec playwright install --only-shell chromium/);
  const apt = browser.trim().split('\n').filter(line => line.includes('playwright install-deps'));
  assert.equal(apt.length, 1);
  assert.equal(apt[0].match(/--filter\b/g)?.length, 1);
});

test('an empty or unknown CI shard fails without running a suite', async () => {
  for (const only of ['', ' ; ', 'not a suite']) {
    assert.equal(await runSuites('all', {
      only, execute: () => assert.fail('invalid selection started a suite'), log: () => {},
    }), 2);
  }
});

test('no deploy suite keeps a separate *-lab.sh identity', () => {
  const testsDir = path.join(__dirname, '..', 'deploy', 'tests');
  for (const entry of fs.readdirSync(testsDir)) {
    assert.ok(!entry.endsWith('.sh') || !entry.includes('-lab'), `deploy/tests/${entry} keeps an orphan lab identity`);
  }
});
