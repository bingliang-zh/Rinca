import { describe, expect, it } from 'vitest';
import { usageSearchParams } from './usageQuery';

describe('usage query params', () => {
  it('keeps explicit provider emptiness and pagination', () => {
    const query = usageSearchParams({
      days: 30, model: 'gpt', provider: '', providerIsNull: true, keyId: 'k', surface: 'llm', limit: 25, offset: 50,
    });
    expect(query.get('days')).toBe('30');
    expect(query.get('provider')).toBe('');
    expect(query.get('providerIsNull')).toBe('1');
    expect(query.get('limit')).toBe('25');
    expect(query.get('offset')).toBe('50');
  });

  it('omits unset filters', () => {
    expect([...usageSearchParams({ days: 7 }).keys()]).toEqual(['days']);
  });
});
