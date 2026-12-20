import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildCodexModelCatalog, toCodexCatalogWireModel } from '../src/codexCatalog';
import { fetchAndValidateCodexModelsApi, validateCodexModelsApiPayload } from '../src/preflightModels';
const data = [{ id: 'new-model', provider: 'self-host', supported_endpoints: ['/responses'],
  max_model_len: 1048576, capabilities: { supports: { reasoning_effort: ['minimal', 'high'] } } }];
const payload = () => ({ data, models: buildCodexModelCatalog(data).map(toCodexCatalogWireModel) });
afterEach(() => vi.unstubAllGlobals());
describe('models API validates canonical upstream facts', () => {
  it('accepts new models without a known-model table', () => {
    expect(validateCodexModelsApiPayload(payload()).status).toBe('pass');
  });
  it.each(['supported_reasoning_levels', 'default_reasoning_level', 'context_window', 'input_modalities'])('rejects invented %s', key => {
    const value = payload();
    Object.assign(value.models[0], { [key]: key === 'input_modalities' ? ['text', 'image'] : key === 'supported_reasoning_levels' ? [] : 123 });
    expect(validateCodexModelsApiPayload(value).status).toBe('fail');
  });
  it('rejects extra aliases and missing models', () => {
    const value = payload();
    expect(validateCodexModelsApiPayload({ ...value, models: [...value.models, { ...value.models[0], slug: 'new-model-alias' }] }).status).toBe('fail');
    expect(validateCodexModelsApiPayload({ ...value, models: [] }).status).toBe('fail');
  });
  it('warns only for a genuinely empty catalog and rejects malformed envelopes', () => {
    expect(validateCodexModelsApiPayload({ data: [], models: [] }).status).toBe('warning');
    expect(validateCodexModelsApiPayload({ models: [] }).status).toBe('fail');
    expect(validateCodexModelsApiPayload({ data: [null], models: [] }).status).toBe('fail');
  });
  it('fetches with bearer authentication and propagates signal', async () => {
    const signal = new AbortController().signal;
    const fetch = vi.fn().mockResolvedValue(Response.json(payload()));
    vi.stubGlobal('fetch', fetch);
    expect((await fetchAndValidateCodexModelsApi('http://hub.test/', 'test-key', signal)).status).toBe('pass');
    expect(fetch).toHaveBeenCalledWith('http://hub.test/api/v1/models', { headers: { Accept: 'application/json', Authorization: 'Bearer test-key' }, signal });
  });
  it('reports HTTP and invalid JSON failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 403 })).mockResolvedValueOnce(new Response('bad json')));
    expect((await fetchAndValidateCodexModelsApi('http://hub.test', 'key')).status).toBe('fail');
    expect((await fetchAndValidateCodexModelsApi('http://hub.test', 'key')).status).toBe('fail');
  });
});
