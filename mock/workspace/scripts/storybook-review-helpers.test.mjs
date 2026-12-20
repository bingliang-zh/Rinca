import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLlmCallManager } from './llm-call-manager.mjs';
import { parseReview, requirePassingReview, storySource } from './storybook-review-helpers.mjs';
test('loads story source and rejects paths outside the workspace', async () => {
  const source = await storySource(process.cwd(), { id: 'x', title: 'A', name: 'B', importPath: './package.json' });
  assert.match(source.source, /agent-workspace-mock/);
  await assert.rejects(storySource(process.cwd(), { id: 'x', importPath: '../package.json' }), /outside workspace/);
});

test('retries the same story until a passing verdict or the attempt limit', async () => {
  const run = createLlmCallManager();
  for (const [statuses, shouldPass] of [[['fail', 'inconclusive', 'pass'], true], [['fail', 'fail', 'fail'], false], [['invalid', 'pass'], true]]) {
    let attempts = 0;
    const result = run(() => {
      const status = statuses[attempts++];
      const text = JSON.stringify({ status, reason: 'source evidence' }) + (status === 'invalid' ? '\n{}' : '');
      return requirePassingReview(parseReview({ output: [{ content: [{ type: 'output_text', text }] }] }), 'story-id');
    });
    if (shouldPass) assert.equal((await result).status, 'pass');
    else await assert.rejects(result, /fail: source evidence/);
    assert.equal(attempts, statuses.length);
  }
});
