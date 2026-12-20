'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { plans, runSuites } = require('./test-suites.cjs');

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
  assert.equal(calls.length, 14);
  assert.deepEqual(calls.map(args => args[0]).sort(), plans.all.map(suite => suite.args[0]).sort());
  assert.match(logs.join('\n'), /Failed:.*Lint.*Storybook AI review/);
  assert.match(logs.join('\n'), /Total wall time: [\d.]+s/);
  for (const command of ['test:compile', 'test:unit:workspace', 'test:unit:go', 'test:sb:ui', 'test:sb:ai',
    'test:sb:browser', 'test:sb:admin', 'test:e2e:integration', 'test:e2e:container', 'test:e2e:deploy',
    'test:e2e:real']) {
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
    log: line => { if (line.startsWith('[PASS] Deployment scripts')) mainFinished.resolve(); },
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
