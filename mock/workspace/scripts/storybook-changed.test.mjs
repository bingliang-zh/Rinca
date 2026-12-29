import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasRelevantChanges, selectChangedReviewScope } from './storybook-changed.mjs';

const stories = [
  { id: 'admin-default--empty', importPath: './src/AdminDefaultModel.stories.tsx' },
  { id: 'app-chat--basic', importPath: './src/AppChatPage.stories.tsx' },
  { id: 'fleet-card--idle', importPath: './src/DeviceCard.stories.tsx' },
];
const sources = {
  '/repo/mock/workspace/src/AdminDefaultModel.stories.tsx': `import { Fixture } from './fixtures/admin';`,
  '/repo/mock/workspace/src/AppChatPage.stories.tsx': `import { Chat } from './views/Chat';`,
  '/repo/mock/workspace/src/DeviceCard.stories.tsx': `import { Card } from './Card';`,
};
const readSource = async abs => sources[abs] || '';

test('skips when no Storybook files or fixtures changed', async () => {
  assert.equal(hasRelevantChanges(['server/src/server.ts', 'cmd/hub-fleet-gateway/main.go']), false);
  const scope = await selectChangedReviewScope({
    changedFiles: ['server/src/server.ts'],
    stories, repoRoot: '/repo', workspaceRoot: '/repo/mock/workspace', readSource,
  });
  assert.equal(scope.mode, 'skip');
  assert.deepEqual(scope.stories, []);
  assert.equal(scope.reviewCategories, false);
});

test('selects directly changed stories and stories importing changed local modules', async () => {
  assert.equal(hasRelevantChanges(['mock/workspace/src/fixtures/admin.tsx']), true);
  const scope = await selectChangedReviewScope({
    changedFiles: ['mock/workspace/src/AppChatPage.stories.tsx', 'mock/workspace/src/fixtures/admin.tsx'],
    stories, repoRoot: '/repo', workspaceRoot: '/repo/mock/workspace', readSource,
  });
  assert.equal(scope.mode, 'changed');
  assert.deepEqual(scope.stories.map(s => s.id), ['admin-default--empty', 'app-chat--basic']);
  assert.equal(scope.reviewCategories, true);
});

test('falls back to full review when review skill or runner changes', async () => {
  assert.equal(hasRelevantChanges(['skills/storybook-review/SKILL.md']), true);
  const scope = await selectChangedReviewScope({
    changedFiles: ['skills/storybook-review/SKILL.md'],
    stories, repoRoot: '/repo', workspaceRoot: '/repo/mock/workspace', readSource,
  });
  assert.equal(scope.mode, 'full');
  assert.equal(scope.stories.length, 3);
  assert.equal(scope.reviewCategories, true);
});
