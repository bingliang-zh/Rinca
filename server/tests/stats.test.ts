import { beforeEach, describe, expect, it, vi } from 'vitest';

const allMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn(() => ({ n: 1 })));
const prepareMock = vi.hoisted(() => vi.fn(() => ({ all: allMock, get: getMock })));

vi.mock('../src/db', () => ({
  getDb: vi.fn(() => ({ prepare: prepareMock })),
}));

vi.mock('../src/auth', () => ({
  getPricing: vi.fn(() => null),
  calcCost: vi.fn(() => 0.01),
  MODEL_PRICING: {},
}));

import { recent } from '../src/stats';

beforeEach(() => {
  allMock.mockReset();
  getMock.mockReturnValue({ n: 1 });
  prepareMock.mockClear();
});

describe('recent usage rows', () => {
  it('surfaces reasoning_effort from the request column', () => {
    allMock.mockReturnValue([
      {
        requestId: 'req_1',
        timestamp: 1,
        apiKeyId: 'key_1',
        provider: 'copilot',
        publicPath: '/api/v1/responses',
        upstreamPath: '/responses',
        model: 'gpt-5.5',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: 200,
        durationMs: 123,
        stream: 0,
        error: null,
        reasoningEffort: 'high',
        metadata: JSON.stringify({ reasoning_effort: 'legacy' }),
      },
    ]);

    expect(recent({ apiKeyId: 'key_1' }).rows[0]).toMatchObject({
      requestId: 'req_1',
      provider: 'copilot',
      publicPath: '/api/v1/responses',
      endpoint: '/api/v1/responses',
      reasoningEffort: 'high',
      stream: false,
    });
  });

  it('keeps old rows without metadata renderable', () => {
    allMock.mockReturnValue([
      {
        requestId: 'req_2',
        timestamp: 2,
        apiKeyId: 'key_1',
        provider: null,
        publicPath: null,
        upstreamPath: null,
        model: 'claude-sonnet-4',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: 200,
        durationMs: 123,
        stream: 1,
        error: null,
        reasoningEffort: null,
        metadata: null,
      },
    ]);

    expect(recent().rows[0]).toMatchObject({
      requestId: 'req_2',
      endpoint: null,
      reasoningEffort: null,
      stream: true,
    });
  });

  it('falls back to legacy metadata reasoning_effort', () => {
    allMock.mockReturnValue([
      {
        requestId: 'req_3',
        timestamp: 3,
        apiKeyId: 'key_1',
        provider: 'copilot',
        publicPath: '/api/v1/responses',
        upstreamPath: '/responses',
        model: 'gpt-5.5',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: 200,
        durationMs: 123,
        stream: 0,
        error: null,
        reasoningEffort: null,
        metadata: JSON.stringify({ reasoning_effort: 'legacy-high' }),
      },
    ]);

    expect(recent().rows[0]).toMatchObject({
      requestId: 'req_3',
      reasoningEffort: 'legacy-high',
    });
  });

  it('computes read-time metrics, preserves durationMs, and hides raw timestamps', () => {
    allMock.mockReturnValue([
      {
        requestId: 'req_4',
        timestamp: 1_700_000_000_000,
        apiKeyId: 'key_1',
        provider: 'azure',
        publicPath: '/api/v1/chat/completions',
        upstreamPath: '/chat/completions',
        model: 'gpt-x',
        inputTokens: 1024,
        outputTokens: 500,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        status: 200,
        durationMs: 9800,
        endTsMs: 1_700_000_009_800,
        firstTokenTsMs: 1_700_000_000_210,
        lastTokenTsMs: 1_700_000_009_400,
        stream: 1,
        error: null,
        reasoningEffort: null,
        metadata: null,
      },
    ]);

    const row = recent().rows[0];
    expect(row).toMatchObject({
      durationMs: 9800,
      ttft: 0.21,
      decode: 9.19,
      duration: 9.8,
      metricsAvailable: true,
    });
    expect(row.decodeTps).toBeCloseTo(500 / 9.19);
    expect(row.prefillTps).toBeCloseTo(1024 / 0.21);
    for (const col of ['endTsMs', 'firstTokenTsMs', 'lastTokenTsMs']) {
      expect(row).not.toHaveProperty(col);
    }
  });
});

it('passes the recorded provider into cost attribution', async () => {
  const { calcCost } = await import('../src/auth');
  allMock.mockReturnValue([{ requestId: 'req_ds', timestamp: 1, apiKeyId: 'key_1', provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 5, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, metadata: null, status: 200, durationMs: 1, stream: 0, error: null }]);
  recent();
  expect(calcCost).toHaveBeenCalledWith('deepseek-v4-pro', 5, 2, 1, 0, null, 1, 'deepseek');
});
