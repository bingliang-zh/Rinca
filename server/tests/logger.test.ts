import { afterEach, describe, expect, it } from 'vitest';
import { emitLogEvent, setLogSinkForTests, type LogEvent } from '../src/logger';
afterEach(() => {
  setLogSinkForTests(null);
});
describe('structured runtime logger', () => {
  it('still redacts legacy Agent preview links from logged public paths', () => {
    const event = emitLogEvent({ level: 'warn', event: 'preview.failed', message: 'Preview failed',
      publicPath: '/api/agent/harness/preview/37c096f0-b83c-42a8-951f-297cd77b8b64/hp1.body.signature/index.html' });
    expect(event.publicPath).toBe('/api/agent/harness/preview/37c096f0-b83c-42a8-951f-297cd77b8b64/[REDACTED]/index.html');
  });
  it('adds the standard envelope and emits to the configured sink', () => {
    const events: LogEvent[] = [];
    setLogSinkForTests((event) => events.push(event));
    const event = emitLogEvent({
      level: 'warn',
      event: 'provider.catalog.refresh_failed',
      message: 'catalog failed',
      provider: 'self-host',
      errorCode: 'provider_unavailable',
      details: { reason: 'connection refused' },
    });
    expect(event.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(events).toEqual([event]);
    expect(event.errorCode).toBe('provider_unavailable');
  });
  it('redacts obvious sensitive details before emitting', () => {
    const events: LogEvent[] = [];
    setLogSinkForTests((event) => events.push(event));
    const event = emitLogEvent({
      level: 'warn',
      event: 'request.forward.failed',
      message: 'forward failed',
      details: {
        reason: 'upstream returned 500',
        authorization: 'Bearer upstream-secret',
        apiKey: 'cpx_secret',
        requestBody: { model: 'secret-model', prompt: 'private' },
        headersDurationMs: 42,
        requestHeaders: { 'x-client-request-id': 'private' },
        nested: {
          token: 'gh_secret',
          password: 'pw',
          safe: 'kept',
        },
      },
    });
    expect(event.details).toEqual({
      reason: 'upstream returned 500',
      authorization: '[REDACTED]',
      apiKey: '[REDACTED]',
      requestBody: '[REDACTED]',
      headersDurationMs: 42,
      requestHeaders: '[REDACTED]',
      nested: {
        token: '[REDACTED]',
        password: '[REDACTED]',
        safe: 'kept',
      },
    });
    expect(events[0]).toEqual(event);
    expect(JSON.stringify(event)).not.toContain('upstream-secret');
    expect(JSON.stringify(event)).not.toContain('cpx_secret');
    expect(JSON.stringify(event)).not.toContain('gh_secret');
  });
});
