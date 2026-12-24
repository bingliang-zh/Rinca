import { defineConfig } from 'vitest/config';

// Real shell processes with temporary profiles; no Docker or browser setup.
export default defineConfig({
  test: { include: ['../tests/platform/codex/*.test.ts'] },
});
