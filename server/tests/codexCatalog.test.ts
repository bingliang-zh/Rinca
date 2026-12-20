import { describe, expect, it } from 'vitest';
import { buildCodexModelCatalog, toCodexCatalogWireModel } from '../src/codexCatalog';

const responses = { path: '/responses', protocol: 'openai-responses' };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: 'GLM-5.3-Flash-EXL3', provider: 'self-host', supported_endpoints: [responses], ...overrides,
});

describe('Codex catalog format adaptation of upstream facts', () => {
  it('preserves all five GLM efforts and the declared default without family preferences', () => {
    const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh'];
    const [model] = buildCodexModelCatalog([row({
      default_reasoning_level: 'minimal',
      capabilities: { supports: { reasoning_effort_by_endpoint: { '/responses': efforts } } },
    })]);
    expect(model.supported_reasoning_levels.map(level => level.effort)).toEqual(efforts);
    expect(model.default_reasoning_level).toBe('minimal');
  });

  it.each(['self-host', 'copilot', 'openai-codex', 'azure', 'deepseek'])('does not invent capabilities for %s', (provider) => {
    const model = toCodexCatalogWireModel(buildCodexModelCatalog([row({ provider })])[0]);
    expect(model.supported_reasoning_levels).toEqual([]);
    expect(model.default_reasoning_level).toBeUndefined();
    expect(model.context_window).toBeUndefined();
    expect(model.max_context_window).toBeUndefined();
    expect(model.input_modalities).toEqual([]);
    expect(model.base_instructions).toBe('');
  });

  it('preserves upstream vocabulary and descriptions, including none and unfamiliar levels', () => {
    const levels = [
      { effort: 'none', description: 'Upstream disabled reasoning' },
      { effort: 'minimal', description: 'Upstream minimal reasoning' },
      { effort: 'future-effort', description: 'Upstream future mode' },
    ];
    const [model] = buildCodexModelCatalog([row({ supported_reasoning_levels: levels })]);
    expect(model.supported_reasoning_levels).toEqual(levels);
    expect(model.default_reasoning_level).toBeUndefined();
  });

  it('treats an explicit empty Responses list as authoritative', () => {
    const [model] = buildCodexModelCatalog([row({
      supported_reasoning_levels: [{ effort: 'xhigh', description: 'Generic' }],
      default_reasoning_level: 'xhigh',
      capabilities: { supports: { reasoning_effort_by_endpoint: { '/responses': [] } } },
    })]);
    expect(model.supported_reasoning_levels).toEqual([]);
    expect(model.default_reasoning_level).toBeUndefined();
  });

  it('copies declared limits without consulting known-model recommendations', () => {
    const [model] = buildCodexModelCatalog([row({
      id: 'qwen3.8-27b-fp8', context_window: 32000, max_model_len: 1048576,
      default_reasoning_level: 'low', capabilities: { supports: { reasoning_effort: ['low', 'high'] } },
    })]);
    expect(model.context_window).toBe(32000);
    expect(model.max_context_window).toBe(1048576);
    expect(model.default_reasoning_level).toBe('low');
    expect(model.visibility).toBe('list');
  });

  it('uses only Responses image facts, not images available on another API', () => {
    const [model] = buildCodexModelCatalog([row({ capabilities: { supports: {
      input_images: true, input_images_by_endpoint: { '/chat/completions': true, '/responses': false },
    } } })]);
    expect(model.input_modalities).not.toContain('image');
  });

  it('lists both Azure GPT deployments alongside subscription models with source notes', () => {
    const models = buildCodexModelCatalog([
      ...['gpt-6.1-sol', 'gpt-6-luna'].map(id => row({ id, provider: 'openai-codex', description: 'Upstream note' })),
      ...['grok-4.7', 'gpt-6.1-sol', 'gpt-6-luna'].map(id => row({ id, provider: 'azure', description: '  ' })),
      row({ id: 'gpt-6-luna', provider: 'azure' }),
    ]).map(toCodexCatalogWireModel);
    expect(models.map(model => model.slug)).toEqual(['gpt-6.1-sol', 'gpt-6-luna', 'grok-4.7', 'azure/gpt-6.1-sol', 'azure/gpt-6-luna']);
    expect(models[0].description).toBe('Upstream note');
    expect(models[3]).toMatchObject({ display_name: 'gpt-6.1-sol (Azure)', description: 'Azure · gpt-6.1-sol' });
    expect(models.every(model => model.description?.trim())).toBe(true);
  });

  it('retains upstream names, descriptions, order and distinct canonical ids', () => {
    const models = buildCodexModelCatalog([
      row({ id: 'gpt-5.4', display_name: 'Upstream GPT', description: 'Upstream description' }),
      row({ id: 'qwen3.8-27b-fp8' }), row({ id: 'gpt-5.4' }),
      row({ id: 'chat-only', supported_endpoints: ['/chat/completions'] }), row({ id: '' }),
    ]);
    expect(models.map(model => model.slug)).toEqual(['gpt-5.4', 'qwen3.8-27b-fp8']);
    expect(models.map(model => model.visibility)).toEqual(['list', 'list']);
    expect(models[0]).toMatchObject({ display_name: 'Upstream GPT', description: 'Upstream description' });
    expect(models[1].description).toBe('Self-Host · qwen3.8-27b-fp8');
  });
});
