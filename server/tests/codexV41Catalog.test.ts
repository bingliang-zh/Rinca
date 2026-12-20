import { describe, expect, it } from 'vitest';
import { buildCodexModelCatalog } from '../src/codexCatalog';
import { codexModelContext, defaultCodexModel, toCodexCatalogWireModel } from '../src/codexSetup';

const slug = 'DeepSeek-V4.1-Flash-1017';

describe('DeepSeek V4.1 Codex catalog', () => {
  it('adds the upstream id beside V4 without changing profile defaults', () => {
    const models = buildCodexModelCatalog([
      { id: 'deepseek-v4-flash-0731', provider: 'self-host', supported_endpoints: ['/responses'], supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'], input_modalities: ['text'] },
      { id: slug, provider: 'self-host', supported_endpoints: ['/responses'], supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'], max_model_len: 1048576, input_modalities: ['text', 'image'] },
    ]);
    const index = models.findIndex((model: { slug: string }) => model.slug === 'deepseek-v4-flash-0731');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(models[index + 1]).toMatchObject({
      slug,
      visibility: 'list',
      context_window: 1048576,
      max_context_window: 1048576,
    });
    expect(models[index + 1].input_modalities).toEqual(['text', 'image']);
    expect(toCodexCatalogWireModel(models[index + 1]).input_modalities).toEqual(['text', 'image']);
    expect(models[index]).toHaveProperty('input_modalities', ['text']);
    expect(models[index + 1].supported_reasoning_levels).toEqual(models[index].supported_reasoning_levels);
    expect(codexModelContext(slug)).toEqual({ window: 272000, max: 1048576 });
    expect(defaultCodexModel('bl').slug).toBe('gpt-6.1-sol');
    expect(defaultCodexModel('bl-local').slug).toBe('qwen3.8-flash-next');
  });

  it('keeps runtime metadata aligned without inventing an unavailable model', () => {
    expect(buildCodexModelCatalog([])).toEqual([]);
    const [runtime] = buildCodexModelCatalog([{
      id: slug,
      provider: 'self-host',
      supported_endpoints: ['/responses'],
      supported_reasoning_levels: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      max_model_len: 1048576,
      input_modalities: ['text', 'image'],
    }]);
    expect(runtime).toBeDefined();
    expect(runtime.default_reasoning_level).toBeUndefined();
    const runtimeWire = toCodexCatalogWireModel(runtime);
    expect(runtimeWire).toMatchObject({
      slug,
      context_window: 1048576,
      max_context_window: 1048576,
    });
  });
});
