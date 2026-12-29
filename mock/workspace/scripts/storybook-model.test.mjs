import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasoningEffort, selectModels } from './storybook-model.mjs';

test('selects an explicit model, reserved default, or preserves catalog order', () => {
  const models = [{ id: 'first', provider: 'self-host' }, { id: 'GLM', provider: 'self-host' }, { id: 'gpt-5', provider: 'azure' }];
  assert.deepEqual(selectModels(models).map(x => x.id), ['first', 'GLM']);
  assert.deepEqual(selectModels(models, 'GLM').map(x => x.id), ['GLM']);
  assert.deepEqual(selectModels(models, 'default', 'gpt-5').map(x => [x.id, x.requestModel]), [['gpt-5', 'default']]);
  assert.throws(() => selectModels(models, 'default', ''), /default model is not configured/);
  assert.throws(() => selectModels(models, 'missing'), /not found/);
});
test('uses requested effort or the highest supported effort', () => {
  const model = { id: 'GLM', supported_reasoning_levels: ['none', 'low', 'high', 'max'] };
  assert.equal(reasoningEffort(model, 'max'), 'max');
  assert.equal(reasoningEffort(model), 'max');
  assert.throws(() => reasoningEffort(model, 'xhigh'), /not supported/);
});
