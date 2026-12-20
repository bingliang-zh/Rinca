import { describe, expect, it } from 'vitest';
import { publicModelList } from '../src/modelCatalogProtocol';

const row = { id: 'example', object: 'model' as const, provider: 'azure' as const, supported_endpoints: [] };
describe('OpenAI model-list protocol boundary', () => {
  it('preserves verified standard fields and Hub metadata', () => {
    expect(publicModelList([{ ...row, created: 1700000000, owned_by: 'OpenAI' }])).toEqual({
      object: 'list', data: [{ ...row, created: 1700000000, owned_by: 'OpenAI' }],
    });
  });
  it('normalizes absent and malformed metadata without guessing creation dates or authors', () => {
    const list = publicModelList([row, { ...row, created: 'bad', owned_by: ' ' }]);
    expect(list.data.every(model => model.created === 0 && model.owned_by === 'azure')).toBe(true);
    const secret = Symbol('internal');
    Object.defineProperty(row, secret, { value: 'private' });
    expect(publicModelList([row]).data[0][secret]).toBe('private');
    expect(JSON.stringify(publicModelList([row]))).not.toContain('private');
    expect(publicModelList([])).toEqual({ object: 'list', data: [] });
  });
});
