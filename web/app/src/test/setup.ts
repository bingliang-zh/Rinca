import { beforeEach } from 'vitest';

class TestStorage {
  private readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  clear() {
    this.values.clear();
  }

  getItem(key: string) {
    return this.values.get(String(key)) ?? null;
  }

  key(index: number) {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string) {
    this.values.delete(String(key));
  }

  setItem(key: string, value: string) {
    this.values.set(String(key), String(value));
  }
}

function installLocalStorage() {
  const storage = new TestStorage();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });

  if (typeof window !== 'undefined') {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: storage,
    });
  }
}

// jsdom does not implement element scrolling; ChatTab scrolls on new turns.
function polyfillScrollTo() {
  if (typeof Element !== 'undefined' && !Element.prototype.scrollTo) {
    Element.prototype.scrollTo = () => {};
  }
}

// jsdom does not implement ResizeObserver; usage charts observe their container.
class TestResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeEach(() => {
  installLocalStorage();
  polyfillScrollTo();
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = TestResizeObserver as unknown as typeof ResizeObserver;
  }
});
