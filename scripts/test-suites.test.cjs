'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { plans, runSuites } = require('./test-suites.cjs');
const { scripts } = require('../package.json');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const workflow = read('.github/workflows/ci.yml');
const job = name => workflow.split(`\n  ${name}:`)[1]?.split(/\n  [a-z]/)[0] ?? '';
const ok = { status: 0 };
const quiet = () => {};

async function run(mode, statuses = {}) {
  const calls = [], logs = [];
  const result = await runSuites(mode, {
    execute: (_command, args) => { calls.push(args); return statuses[args[0]] ?? ok; },
    log: line => logs.push(line),
  });
  return { calls, result, logs };
}

test('quick scopes the workspace and stops on failure or interruption', async () => {
  const { result, calls } = await run('quick');
  assert.equal(result, 0);
  const args = calls.at(-1);
  assert.deepEqual(args.filter((_, index) => args[index - 1] === '--filter'), [
    '@hub/agent-contract', 'agent-workspace-mock', '@hub/pi-agent', '@hub/admin',
  ]);
  assert.equal((await run('quick', { lint: { status: 1 } })).calls.length, 1);
  const interrupted = await run('quick', { lint: { signal: 'SIGTERM' } });
  assert.deepEqual(interrupted.calls, [['lint']]);
  assert.equal(interrupted.result, 143);
});

test('all covers every tier once and reports failures from both queues', async () => {
  const { calls, result, logs } = await run('all', {
    lint: { status: 1 }, 'test:sb:ai': { error: new Error('spawn failed') },
  });
  assert.equal(result, 1);
  const commands = calls.map(args => args[0]).sort();
  assert.ok(calls.some(args => args.includes('vitest.containers.config.ts')));
  assert.deepEqual(commands, ['lint', 'test:compile', 'test:unit:workspace', 'test:unit:scripts', 'test:unit:go',
    'test:deploy:engine', 'test:unit:engine-compat', 'test:sb:ui', 'test:sb:ai', 'test:sb:browser', 'test:sb:admin',
    'test:integration', 'test:platform', 'test:e2e:container', 'test:deploy:scripts', 'test:deploy:network',
    'test:e2e:devices:engine', 'test:e2e:devices:fleet', 'test:platform:fleet-smoke'].sort());
  assert.match(logs.join('\n'), /Failed:.*Lint.*Storybook AI review/);
  assert.match(logs.join('\n'), /Total wall time: [\d.]+s/);
});

test('all overlaps AI review with the serial queue, then runs Fleet browser', async () => {
  const review = Promise.withResolvers(), pixel = Promise.withResolvers();
  const started = Promise.withResolvers(), finished = Promise.withResolvers();
  const calls = [];
  const running = runSuites('all', {
    execute: (_command, [suite]) => {
      calls.push(suite);
      if (suite === 'test:sb:ai') return review.promise;
      if (suite === 'test:sb:ui') { started.resolve(); return pixel.promise; }
      return ok;
    },
    log: line => { if (line.startsWith('[PASS] Deployment: scripts')) finished.resolve(); },
  });
  await started.promise;
  assert.ok(calls.includes('test:sb:ai') && !calls.includes('test:e2e:container'));
  pixel.resolve(ok);
  await finished.promise;
  assert.ok(calls.includes('test:e2e:container') && !calls.includes('test:sb:browser'));
  review.resolve(ok);
  assert.equal(await running, 0);
  assert.equal(calls.at(-1), 'test:sb:browser');
});

test('an interruption cancels the other queue and prevents later launches', async () => {
  const calls = [], cancelled = [];
  const result = await runSuites('all', {
    execute: (_command, [suite], { signal }) => {
      calls.push(suite);
      if (suite === 'test:sb:ai') return { status: 130 };
      return new Promise(resolve => signal.addEventListener('abort', () => {
        cancelled.push(signal.reason);
        resolve({ signal: signal.reason });
      }, { once: true }));
    }, log: quiet,
  });
  assert.deepEqual(calls.sort(), ['lint', 'test:sb:ai']);
  assert.deepEqual(cancelled, ['SIGINT']);
  assert.equal(result, 130);
});

test('deploy and device groups own disjoint cases; both auth-on paths remain mandatory', () => {
  const dir = path.join(__dirname, '../e2e/devices');
  const groups = { engine: ['engine-auth-on.test.sh:fresh', 'engine-auth-on.test.sh:resume',
    'engine-auth-off.test.sh', 'engine-daemon-tailnet.test.sh'], fleet: ['fleet-device-auth-on.test.sh', 'fleet-device-auth-off.test.sh'] };
  for (const [name, scenarios] of Object.entries(groups)) {
    assert.equal(scripts[`test:e2e:devices:${name}`], `bash e2e/devices/run.sh ${scenarios.join(' ')}`);
  }
  const files = [...new Set(Object.values(groups).flat().map(s => s.split(':')[0]))];
  assert.deepEqual(fs.readdirSync(dir).filter(f => f.endsWith('.test.sh')).sort(), files.sort());
  for (const file of files) {
    const body = read(`e2e/devices/${file}`);
    assert.match(body, /wall_clock_limit=300/, file);
    assert.doesNotMatch(body, /assert_invalid_network_mode|go build .*hub-engine-daemon/, file);
  }
  assert.equal(scripts['test:e2e:deploy'], 'pnpm run test:deploy && pnpm run test:e2e:devices');
  assert.match(scripts['test:deploy'], /test:deploy:network/);
  assert.equal(scripts['test:integration'], 'pnpm --filter @hub/server test:integration');
  assert.doesNotMatch(scripts['test:e2e'], /platform|integration/);
  assert.deepEqual(plans.all.filter(s => scripts[s.args[0]]?.includes('go test ./cmd/')).map(s => s.name), ['Unit: Go']);
  assert.ok(!fs.readdirSync(path.join(__dirname, '../deploy/tests')).some(f => f.endsWith('-lab.sh')));
});

test('one private build directory per device batch, cleaned even after a failure', async () => {
  const dirs = [];
  const result = await runSuites('all', { only: 'Device E2E: engine;Deployment: engine devices;Deployment: fleet devices', log: quiet,
    execute: (_, args, { engineDir }) => {
      assert.ok(fs.statSync(engineDir).isDirectory());
      dirs.push(engineDir);
      return { status: 1 };
    } });
  assert.equal(result, 1);
  assert.equal(dirs.length, 2);
  assert.equal(dirs[0], dirs[1]);
  assert.ok(!fs.existsSync(dirs[0]));
});

test('CI and the manual-only AI review cover the full plan exactly once', () => {
  const suites = [...workflow.matchAll(/^\s+suites: '([^']+)'$/gm)].flatMap(([, names]) => names.split(';'));
  const e2e = job('test-e2e-lab');
  assert.match(e2e, /name: test \(e2e \+ platform-codex\)/);
  assert.match(e2e, /if: \$\{\{ github.event_name != 'pull_request'/);
  assert.match(e2e, /pnpm --filter @hub\/e2e exec playwright install --only-shell chromium/);
  assert.ok(suites.includes('Server integration') && suites.includes('Platform: Codex runtime'));
  assert.ok(!suites.includes('Platform: Codex'));
  suites.push(...e2e.match(/pnpm test:ci --only '(Docker E2E;Platform: Codex)'/)[1].split(';'));
  assert.deepEqual(plans.all.find(s => s.name === 'Platform: Codex')?.args, ['test:platform', 'codex']);
  const ciAi = job('ai-review');
  assert.match(ciAi, /name: test \(ai-review\)/);
  assert.match(ciAi, /continue-on-error: true/);
  assert.match(ciAi, /run: pnpm test:ci --only 'Storybook AI review'/);
  const ai = read('.github/workflows/ai-review.yml');
  assert.match(ai, /^on:\s*\n  workflow_dispatch:\s*\n\S/m);
  assert.match(ai, /name: test \(ai-review\)/);
  assert.match(ai, /run: pnpm test:ci --only 'Storybook AI review'/);
  assert.doesNotMatch(ai, /continue-on-error/);
  const native = plans.all.find(suite => suite.name === 'Platform: Fleet smoke');
  assert.deepEqual([native.command, ...native.args], ['pnpm', 'test:platform:fleet-smoke']);
  assert.match(workflow, /run: pnpm test:platform:fleet-smoke/);
  assert.deepEqual([...suites, 'Storybook AI review', native.name].sort(), plans.all.map(s => s.name).sort());
});

test('merge-gate requires both PR dependencies to succeed even when a job was skipped', () => {
  const gate = job('merge-gate');
  assert.match(gate, /needs: \[secret-audit, test-shards\]/);
  assert.match(gate, /always\(\) && github.event_name == 'pull_request'/);
  assert.match(gate, /\$AUDIT == success && \$SHARDS == success/);
});

test('platform checks cover Linux and run the Windows parser once', () => {
  const native = job('fleet-native');
  assert.match(native, /name: test \(platform-fleet-\$\{\{ matrix.os \}\}-off\)/);
  assert.deepEqual([...native.matchAll(/- os: (\w+)\n\s+runner: ([\w.-]+)/g)].map(m => m.slice(1)),
    [['macos', 'macos-latest'], ['windows', 'windows-2025']]);
  const linux = job('linux-onboarding');
  assert.match(linux, /runs-on: ubuntu-24.04/);
  assert.match(linux, /surface: \[engine, fleet\]\s+mode: \['off', 'on'\]/);
  assert.match(linux, /run\.sh "\$SURFACE" "\$AUTH_MODE" native/);
  assert.match(linux, /if-no-files-found: error/);
  assert.match(native, /if-no-files-found: error/);
  assert.match(native, /pnpm --filter @hub\/server exec tsc\n/);
  assert.doesNotMatch(native, /pnpm --filter @hub\/server build/);
  assert.match(native, /runner.os == 'Windows'[^\n]*\n +shell: powershell\n +run: .*windows-parser/);
  assert.match(job('e2e-windows'), /inputs.windows_only[^\n]*\n +shell: powershell\n +run: .*windows-parser/);
  assert.match(workflow, /name: build \(platform\)/);
  assert.match(workflow, /name: test \(platform-fleet-windows-on\)/);
  const engineNative = job('engine-native');
  assert.match(engineNative, /name: test \(platform-engine-\$\{\{ matrix.os \}\}-off\)/);
  assert.deepEqual([...engineNative.matchAll(/- os: (\w+)\n\s+runner: ([\w.-]+)/g)].map(m => m.slice(1)),
    [['macos', 'macos-latest'], ['windows', 'windows-2025']]);
  assert.match(job('e2e-macos'), /name: test \(platform-macos-on\)/);
  assert.doesNotMatch(workflow, /device-enrollment-gate:/);
});

test('the secret audit gates PRs incrementally and audits full history off the PR path', () => {
  const audit = job('secret-audit');
  assert.match(audit, /EVENT_NAME: \$\{\{ github.event_name \}\}/);
  assert.match(audit, /if \[\[ "\$EVENT_NAME" == pull_request \]\]/);
  assert.match(audit, /log_opts="origin\/\$\{BASE_REF\}\.\.HEAD"/);
  assert.match(audit, /log_opts='--all'/);
  assert.match(audit, /git \/repo --log-opts="\$log_opts"/);
  assert.match(audit, /ghcr\.io\/gitleaks\/gitleaks:v8\.30\.1/);
});

test('Playwright OS packages install once on the browser runner', () => {
  const browser = workflow.match(/- name: Install Playwright browsers\n([\s\S]*?)(?=^      (?:#|-) |$(?![\s\S]))/m)[1];
  assert.match(browser, /matrix\.shard\.name == 'storybook'/);
  assert.doesNotMatch(browser, /matrix\.shard\.name == 'ai-review'/);
  const apt = browser.split('\n').filter(line => line.includes('playwright install-deps'));
  assert.equal(apt.length, 1);
  assert.equal(apt[0].match(/--filter\b/g)?.length, 1);
});

test('an empty or unknown CI shard fails without running a suite', async () => {
  for (const only of ['', ' ; ', 'not a suite']) {
    assert.equal(await runSuites('all', { only, execute: () => assert.fail('invalid selection started a suite'), log: quiet }), 2);
  }
});
