import { describe, expect, it } from 'vitest';
import * as shared from '@hub/agent-contract';
import { AGENT_MAX_FIELD_BYTES, AGENT_MAX_TOTAL_IMAGE_BYTES, AGENT_REQUEST_BODY_LIMIT_BYTES } from '../src/agent';
import * as bridge from '../../deploy/pi-agent/src/contract';

// The browser, the Hub, and the bridge validate the same request, so a bound or
// vocabulary that only one side enforces is a contract break, not a detail. The
// three imports below are what each component actually loads at runtime.
describe('shared agent contract', () => {
  it('is the single source for the limits the Hub validates', () => {
    expect(AGENT_REQUEST_BODY_LIMIT_BYTES).toBe(shared.REQUEST_BODY_LIMIT_BYTES);
    expect(AGENT_MAX_FIELD_BYTES).toBe(shared.MAX_FIELD_BYTES);
    expect(AGENT_MAX_TOTAL_IMAGE_BYTES).toBe(shared.MAX_TOTAL_IMAGE_BYTES);
  });

  it('is the single source for the limits the bridge validates', () => {
    expect(bridge.AGENT_REQUEST_BODY_LIMIT_BYTES).toBe(shared.REQUEST_BODY_LIMIT_BYTES);
    expect(bridge.AGENT_MAX_HISTORY_MESSAGES).toBe(shared.MAX_HISTORY_MESSAGES);
    expect(bridge.AGENT_MAX_HISTORY_TAIL).toBe(shared.MAX_HISTORY_TAIL);
    expect(bridge.AGENT_IMAGE_MEDIA_TYPES).toEqual(shared.IMAGE_MEDIA_TYPES);
    expect(bridge.AGENT_PUBLIC_EVENTS).toEqual(shared.PUBLIC_EVENTS);
    expect(bridge.AGENT_TERMINAL_EVENT_TYPES).toEqual(shared.TERMINAL_EVENTS);
    expect(bridge.AGENT_ERROR_CODES).toEqual(shared.ERROR_CODES);
  });

  it('agrees on the terminal event that must end every turn', () => {
    for (const type of shared.TERMINAL_EVENTS) {
      expect(bridge.isTerminalEvent({ type } as never)).toBe(true);
      expect(shared.isTerminalEvent(type)).toBe(true);
    }
    expect(bridge.isTerminalEvent({ type: 'usage' } as never)).toBe(false);
  });
});
