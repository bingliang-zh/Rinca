import { describe, expect, it } from 'vitest';
import type { ProviderInfo } from './api';
import { clearProviderDiagnosticsCache, readProviderDiagnosticsCache, writeProviderDiagnosticsCache } from './providerCache';

function storage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() { return values.size; },
  };
}

const provider: ProviderInfo = {
  id: 'self-host',
  name: 'Self-host',
  configured: true,
  available: true,
  models: [{ id: 'qwen', supportedEndpoints: ['/chat/completions'] }],
};

describe('provider diagnostics cache', () => {
  it('hydrates provider details before the live refresh completes', () => {
    const cached = storage();
    writeProviderDiagnosticsCache([provider], cached, 1_000);
    expect(readProviderDiagnosticsCache(cached, 2_000)).toEqual([provider]);
  });

  it('ignores expired data and can clear the session cache', () => {
    const cached = storage();
    writeProviderDiagnosticsCache([provider], cached, 1_000);
    expect(readProviderDiagnosticsCache(cached, 86_401_001)).toEqual([]);
    clearProviderDiagnosticsCache(cached);
    expect(readProviderDiagnosticsCache(cached, 2_000)).toEqual([]);
  });
});
