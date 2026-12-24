import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { componentTestCoverage, missingCaptures, visualSnapshotCoverage, obsoleteVisualSnapshots } from './storybook-ui-validation.mjs';

test('requires one passed component test per story, with no skips', () => {
  assert.equal(componentTestCoverage(' Tests  62 passed (62)', 62), true);
  assert.equal(componentTestCoverage(' Tests  61 passed | 1 skipped (62)', 62), false);
  assert.equal(componentTestCoverage(' Tests  61 passed (61)', 62), false);
});

test('requires the declared viewport capture and counts overlapping story names once', () => {
  assert.deepEqual(missingCaptures(['a.png', 'a-viewport.png'], ['a.png']), ['a-viewport.png']);
  const stories = ['LLM', 'LLM Help'].map(name => ({ id: name, name, importPath: './src/Usage.tsx' }));
  const coverage = visualSnapshotCoverage(stories, { 'Usage.tsx': ['llm-help-state.png'] });
  assert.equal(coverage.total, 1);
  assert.equal(coverage.missing[0].id, 'LLM');
});


test('requires one visual golden per story and all declared interaction states', () => {
  const stories = [{ id: 'app-fleet-chat--mode-switch-keeps-the-draft', name: 'Mode Switch', importPath: './src/chat.stories.tsx' }];
  const states = { 'chat.stories.tsx': ['mode-switch-rich.png', 'mode-switch-tui.png'] };
  assert.deepEqual(visualSnapshotCoverage(stories, states).insufficient, []);
  assert.equal(visualSnapshotCoverage(stories, { 'chat.stories.tsx': ['mode-switch-rich.png'] }).insufficient.length, 1);
  assert.equal(visualSnapshotCoverage(stories, {}).missing.length, 1);
});

test('requires all five Engine Enrollment states', () => {
  const source = 'AdminEngineDevice.stories.tsx';
  const stories = [{ id: 'admin-engine-device--engine-enrollment', name: 'Engine Enrollment', importPath: `./src/${source}` }];
  const steps = ['01hardwarepanel', '02createtoken', '03commandissued', '04deviceenrolled', '05deviceunenrolled']
    .map(step => `engine-enrollment-${step}.png`);
  assert.deepEqual(visualSnapshotCoverage(stories, { [source]: steps }).insufficient, []);
  assert.equal(visualSnapshotCoverage(stories, { [source]: steps.slice(0, 4) }).insufficient.length, 1);
});

test('detects unreferenced visual golden files', () => {
  assert.deepEqual(obsoleteVisualSnapshots([{ name: 'Current', importPath: './src/Current.stories.tsx' }], {
    'Current.stories.tsx': ['current-state.png'], 'Old.stories.tsx': ['old-state.png'],
  }), ['Old.stories.tsx/old-state.png']);
});
