import { defineConfig } from 'vitest/config';

/**
 * The tests that boot the real HTTP app against a temporary SQLite store (plus
 * the ones that spawn a real peer) verify a boundary, not our logic, so they
 * run in the E2E tier: `pnpm test:e2e:integration`. Everything else is a unit
 * test and runs in `pnpm test:unit`. A plain `vitest run` runs both projects.
 */
const integration = [
  'tests/integration/historyRoutes.test.ts',
  'tests/**/*.integration.test.ts',
  'tests/adminLoginPage.test.ts',
  'tests/adminPreflightRoute.test.ts',
  'tests/adminProvidersRoute.test.ts',
  'tests/adminStatsRecentRoute.test.ts',
  'tests/agentRoute.test.ts',
  'tests/codexDownloadsRoute.test.ts',
  'tests/codexSearchRoute.test.ts',
  'tests/comfyuiNativeRoute.test.ts',
  'tests/comfyuiOps.test.ts',
  'tests/comfyuiOpsRoute.test.ts',
  'tests/deepseek502.test.ts',
  'tests/hardwareMonitor.test.ts',
  'tests/hardwareMonitorRoute.test.ts',
  'tests/imageHistoryPersistence.test.ts',
  'tests/selfHostVerify.test.ts',
  'tests/serverExtraRoute.test.ts',
  'tests/serverForwarding*.test.ts',
  'tests/serverModelsRoute.test.ts',
  'tests/servicePing.test.ts',
  'tests/trustedLanModeRoute.test.ts',
  'tests/ttsRoute.test.ts',
  'tests/usagePerfRoute.test.ts',
  'tests/workspaceRoute.test.ts',
];

const shared = { include: ['tests/**/*.test.ts'] };

export default defineConfig({
  test: {
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          ...shared,
          exclude: ['**/node_modules/**', '**/dist/**', ...integration],
        },
      },
      { extends: true, test: { name: 'integration', include: integration } },
    ],
  },
});
