import { defineConfig } from 'vitest/config';
import e2e from './vitest.config.ts';

// The nightly batch shares a single Pi/Hub build across both categories.
// Standalone E2E uses vitest.config.ts and never discovers platform specs.
export default defineConfig({
  test: { ...e2e.test, include: ['**/*.spec.ts', '../tests/platform/codex/*.spec.ts'] },
});
