/** Settings are JSON data. Arrays are atomic values, never index-wise patches. */
export type DeepPartial<T> = T extends readonly unknown[] ? T
  : T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validate(value: unknown): void {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' ||
      typeof value === 'bigint' || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new Error('Settings patches must contain JSON values');
  }
  if (Array.isArray(value)) { value.forEach(validate); return; }
  if (!isObject(value)) return;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    throw new Error('Settings patches must contain plain objects');
  }
  for (const [key, child] of Object.entries(value)) {
    // Scalar dictionary keys may be literal model IDs. Object paths through
    // prototype-sensitive keys are never accepted.
    if (['__proto__', 'prototype', 'constructor'].includes(key) && child !== null && typeof child === 'object') {
      throw new Error('Unsafe settings patch path');
    }
    validate(child);
  }
}

function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((value, index) => equal(value, b[index]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

export function isSettingsPatchEmpty(patch: object): boolean {
  return Object.values(patch).every(value => isObject(value) && isSettingsPatchEmpty(value));
}

export function applySettingsPatch<T extends object>(saved: T, patch: DeepPartial<T>): T {
  validate(patch);
  const merge = (base: unknown, delta: unknown): unknown => {
    if (!isObject(delta)) return structuredClone(delta);
    const result = { ...(isObject(base) ? base : {}) };
    for (const [key, value] of Object.entries(delta)) {
      Object.defineProperty(result, key, {
        value: merge(isObject(base) && Object.hasOwn(base, key) ? base[key] : undefined, value),
        enumerable: true, configurable: true, writable: true,
      });
    }
    return result;
  };
  return merge(saved, patch) as T;
}

export function diffSettings<T extends object>(saved: T, current: T): DeepPartial<T> {
  validate(current);
  const diff = (base: unknown, value: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(Object.entries(value).flatMap(([key, next]) => {
      const before = isObject(base) && Object.hasOwn(base, key) ? base[key] : undefined;
      if (equal(before, next)) return [];
      const change = isObject(next) ? diff(before, next) : next;
      return isObject(change) && isSettingsPatchEmpty(change) ? [] : [[key, change]];
    }));
  return diff(saved, current as Record<string, unknown>) as DeepPartial<T>;
}
