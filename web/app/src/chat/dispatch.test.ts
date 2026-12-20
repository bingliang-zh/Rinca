import { afterEach, describe, expect, it } from 'vitest';
import { MODEL_LABELS, resolveModelDispatch, setModelDispatchEntries } from './dispatch';
import { CLAUDE_LABELS } from './claude';

afterEach(() => {
  setModelDispatchEntries({});
});

describe('chat dispatch model resolution', () => {
  it('labels exact dotted Claude model ids from the catalog', () => {
    expect(CLAUDE_LABELS['claude-sonnet-4.6']).toBe('Sonnet 4.6');
    expect(MODEL_LABELS['claude-sonnet-4.6']).toBe('Sonnet 4.6');
  });

  it('resolves provider-scoped selection keys to scoped URLs and raw model ids', () => {
    setModelDispatchEntries({
      'self-host:shared-model': {
        provider: 'self-host',
        modelId: 'shared-model',
        endpoints: ['/chat/completions'],
      },
    });

    expect(resolveModelDispatch('self-host:shared-model')).toEqual({
      kind: 'openai-chat',
      modelId: 'shared-model',
      endpoint: '/chat/completions',
      apiPath: '/api/self-host/v1/chat/completions',
    });
  });
});
