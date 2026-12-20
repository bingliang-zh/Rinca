import { defineConfig } from 'vitest/config';

// The E2E suite boots real containers; give the build and boot generous
// timeouts. Scenario files live next to this config (pi-image.spec.ts, ...).
export default defineConfig({
  test: {
    include: ['**/*.spec.ts'],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    maxConcurrency: 1,
    // Scenario files boot one container each and share image builds through
    // a cross-process tag lock (harness/image-builds.ts), so files overlap.
    fileParallelism: true,
    // Each file pairs a hub container with a host Chromium, and every
    // container lands in the same (often small, e.g. 4-CPU colima) docker
    // VM: all six files at once starve scroll/repaint waits there. Four
    // concurrent scenarios keep the docker VM near its core count on a
    // typical dev box while still collapsing six serial runs into two
    // overlapping waves.
    maxWorkers: 4,
  },
});
