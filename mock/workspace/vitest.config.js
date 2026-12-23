import { storybookVis } from 'storybook-addon-vis/vitest-plugin';
import { visPaths, visualTimezone } from './.storybook/vis.config.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { storybookTest } from '@storybook/addon-vitest/vitest-plugin';
import { playwright } from '@vitest/browser-playwright';
import { watchStory, finishStory, prepareViewport, saveViewport } from './scripts/viewport-capture.mjs';
import { reviewTextRaster } from './scripts/text-raster-gate.mjs';

const dirname = path.dirname(fileURLToPath(import.meta.url));
const visualContainer = process.env.STORYBOOK_VISUAL_CONTAINER === '1';

/* Golden image policy: vis baselines are platform-specific and only the
 * pinned linux/amd64 Storybook container (scripts/storybook-ui-container.sh,
 * `pnpm test:sb:ui`) is allowed to compare or record them. Guard the suite
 * entry so a host-side `vitest --project storybook` on another platform
 * fails immediately instead of quietly recording foreign goldens. */
if (process.platform !== 'linux' || process.arch !== 'x64') {
  throw new Error(
    `vis goldens are x86-64 Linux only (this host: ${process.platform}/${process.arch}). ` +
    'Run pixel comparisons and golden updates through the pinned container: pnpm test:sb:ui [--update-vis].',
  );
}

/* Every workspace acceptance check runs as a Storybook test: the plugin turns
   each story into a test, so a play() function asserts behaviour in the real
   shipped component and toMatchScreenshot guards its pixels. One browser, one
   viewport per story, so a case is reproducible from its story URL alone. */
/* The app package carries its own React, so without dedupe the browser bundle
   loads two copies and hooks resolve against the wrong dispatcher. */
export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom', 'react-dom/client', 'react-router-dom'] },
  test: {
    fileParallelism: true,
    /* Each story-project worker drives its own Chromium; four fit the
       32-core reference box but OOM-crash the browser connection inside a
       4-CPU/6GB dev VM (colima), which is where the pinned container runs
       on laptops. Scale with the container's cores: small VMs get two
       workers, anything roomier keeps the full four. */
    maxWorkers: Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2))),
    minWorkers: 1,
    sequence: { concurrent: false },
    expect: { poll: { timeout: 10000, interval: 50 } },
    projects: [{
      extends: true,
      plugins: [storybookTest({ configDir: path.join(dirname, '.storybook') }), storybookVis({ ...visPaths, failureThreshold: 0, failureThresholdType: 'pixel', diffOptions: { threshold: 0, includeAA: true } })],
      test: {
        name: 'storybook', testTimeout: 45000,
        env: { VITE_CAPTURE_PAGES: process.env.STORYBOOK_PAGE_DIR ? '1' : '0' },
        setupFiles: [path.join(dirname, '.storybook/vis.setup.js')],
        includeSourceTags: [],
        browser: {
          enabled: true, headless: true,
          commands: { reviewTextRaster, watchStory, finishStory, prepareViewport, saveViewport },
          api: { allowWrite: true, ...(visualContainer ? { host: '127.0.0.1', port: 63315, strictPort: true } : {}) },
          // Blink's own font-render knobs (independent of fontconfig) plus a
          // color-profile pin: the fontconfig drop-in pins FreeType's choices,
          // but these flags pin Blink's hinting/LCD/color decisions, so the
          // raster has no host- or session-dependent branch left to take.
          launchOptions: {
            args: [
              '--font-render-hinting=full',
              '--disable-lcd-text',
              '--force-color-profile=srgb',
              '--disable-gpu',
              // Rosetta hosts expose no AVX2; pin SSE-only SIMD dispatch so the
              // rasterizer on an emulated Mac takes the same code path as a
              // native x86_64 runner (measured: the two SIMD paths hint the
              // autohinter differently and the terminal goldens split).
              '--disable-avx',
              '--disable-avx2',
            ],
          },
          provider: playwright({ contextOptions: { timezoneId: visualTimezone } }),
          instances: [{ browser: 'chromium' }],
        },
      },
    }],
  },
});
