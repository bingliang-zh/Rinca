import { describe, expect, it } from 'vitest';
import { selectFleetTransport } from '../src/fleetTransports';

describe('Fleet transport selection', () => {
  it('prefers WebSocket when both sides support it', () => {
    expect(selectFleetTransport(['websocket', 'quic'], ['quic', 'websocket'])).toBe('websocket');
    expect(selectFleetTransport(['quic'], ['websocket', 'quic'])).toBe('quic');
  });
  it('honors an explicit transport without fallback', () => {
    expect(selectFleetTransport(['websocket', 'quic'], ['websocket', 'quic'], 'quic')).toBe('quic');
    expect(selectFleetTransport(['websocket'], ['websocket', 'quic'], 'quic')).toBeNull();
    expect(selectFleetTransport(['quic'], ['websocket'])).toBeNull();
  });
});
