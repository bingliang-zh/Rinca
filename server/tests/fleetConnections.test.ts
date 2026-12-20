import { expect, it, vi } from 'vitest';
import { FleetConnections } from '../src/fleetConnections';

it('replaces only the same device and ignores late closes from the previous connection', () => {
  const registry = new FleetConnections(), old = { close: vi.fn() }, fresh = { close: vi.fn() }, other = { close: vi.fn() };
  registry.attach('a', 'owner', old); registry.attach('b', 'owner', other);
  registry.attach('a', 'owner', fresh);
  expect(old.close).toHaveBeenCalledOnce();
  registry.detach('a', old);
  expect(registry.get('a')).toBe(fresh);
  registry.closeOwner('owner');
  expect(fresh.close).toHaveBeenCalledOnce(); expect(other.close).toHaveBeenCalledOnce();
});

it('tracks the reported gateway revision per device and resets it on reattach', () => {
  const registry = new FleetConnections(), first = { close: vi.fn() }, second = { close: vi.fn() };
  registry.attach('a', 'owner', first);
  expect(registry.revision('a')).toBeUndefined();
  expect(registry.setRevision('a', second, 'f'.repeat(64))).toBe(false);
  expect(registry.setRevision('a', first, 'f'.repeat(64))).toBe(true);
  expect(registry.revision('a')).toBe('f'.repeat(64));
  registry.attach('a', 'owner', second);
  expect(registry.revision('a')).toBeUndefined();
  expect(registry.setRevision('a', second, null)).toBe(true);
  expect(registry.revision('a')).toBeNull();
});
