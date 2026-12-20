import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const sharedStyles = readFileSync(new URL('../../shared/src/styles.module.css', import.meta.url), 'utf8').replace(/:global\(([^{}]+)\)\s*(?=\{)/g, '\n$1 ');
const tooltipStyles = readFileSync(new URL('../../shared/src/components/TooltipLayer.module.css', import.meta.url), 'utf8');
const usagePieStyles = readFileSync(new URL('../../shared/src/components/UsagePie.module.css', import.meta.url), 'utf8');
const usageStyles = readFileSync(new URL('../../shared/src/usage/UsageView.module.css', import.meta.url), 'utf8').replace(/\s+/g, ' ');
const adminStyles = readFileSync(new URL('./index.module.css', import.meta.url), 'utf8').replace(/:global\(((?:[^()]|\([^()]*\))*)\)/g, '$1').replace(/\s*\{/g, ' {');
const adminUIStyles = readFileSync(new URL('./adminUI.module.css', import.meta.url), 'utf8');
const providerSummaryStyles = readFileSync(new URL('./components/common/ProviderStatusSummary.module.css', import.meta.url), 'utf8').replace(/:global\(([^{}]+)\)/g, '$1').replace(/\s*\{/g, ' {');
const diagnosticsSource = readFileSync(new URL('./components/ProviderDiagnostics.tsx', import.meta.url), 'utf8');
const diagnosticsStyles = readFileSync(new URL('./components/ProviderDiagnostics.module.css', import.meta.url), 'utf8').replace(/:where\(\.root\)\s*/g, '').replace(/:global\(((?:[^()]|\([^()]*\))*)\)/g, '$1').replace(/\s*\{/g, ' {');
const llmCatalogSource = readFileSync(new URL('./pages/LLMCatalog.tsx', import.meta.url), 'utf8');
const providersCatalogSource = readFileSync(new URL('./pages/ProvidersCatalog.tsx', import.meta.url), 'utf8');
const usageCatalogSource = readFileSync(new URL('./pages/UsageCatalog.tsx', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('./pages/Dashboard.tsx', import.meta.url), 'utf8');
const dashboardStyles = readFileSync(new URL('./pages/Dashboard.module.css', import.meta.url), 'utf8');
const dashboardModelSource = readFileSync(new URL('./dashboardModel.ts', import.meta.url), 'utf8');
const layoutSource = readFileSync(new URL('./Layout.tsx', import.meta.url), 'utf8');
const appearanceSource = readFileSync(new URL('./AppearanceSwitch.tsx', import.meta.url), 'utf8');
const appearanceStyles = readFileSync(new URL('./AppearanceSwitch.module.css', import.meta.url), 'utf8');
const themeSource = readFileSync(new URL('./theme.ts', import.meta.url), 'utf8');
const visibilitySource = readFileSync(new URL('./apiKeyNameVisibility.tsx', import.meta.url), 'utf8');
const visibilitySwitchSource = readFileSync(new URL('./ApiKeyNameVisibilitySwitch.tsx', import.meta.url), 'utf8');
const visibilitySwitchStyles = readFileSync(new URL('./ApiKeyNameVisibilitySwitch.module.css', import.meta.url), 'utf8');
const serviceCatalogSource = readFileSync(new URL('./pages/ServiceCatalog.tsx', import.meta.url), 'utf8');
const preflightSource = readFileSync(new URL('./components/PreflightSuite.tsx', import.meta.url), 'utf8');
const coverageSource = readFileSync(new URL('./components/PreflightCoverageDialog.tsx', import.meta.url), 'utf8');
const preflightStyles = readFileSync(new URL('./components/PreflightSuite.module.css', import.meta.url), 'utf8').replace(/:where\(\.root\)\s*/g, '').replace(/:global\(((?:[^()]|\([^()]*\))*)\)/g, '$1').replace(/\s*\{/g, ' {');
const comfyuiOperationsSource = readFileSync(new URL('./pages/ComfyUIOperations.tsx', import.meta.url), 'utf8');
const comfyuiOperationsStyles = readFileSync(new URL('./pages/ComfyUIOperations.module.css', import.meta.url), 'utf8');
const sharedModelStoreSource = readFileSync(new URL('../../shared/src/components/ComfyUIModelStore.tsx', import.meta.url), 'utf8');
const hardwareMonitorSource = readFileSync(new URL('./pages/HardwareMonitor.tsx', import.meta.url), 'utf8');
const refreshDiscStyles = readFileSync(new URL('./hwRefreshDisc.module.css', import.meta.url), 'utf8');
const hardwareStyles = readFileSync(new URL('./pages/HardwareMonitor.module.css', import.meta.url), 'utf8').replace(/:global\(([^{}]+)\)\s*(?=\{)/g, '\n$1 ').replace(/\.root\s+/g, '');
const sharedUsageViewSource = readFileSync(new URL('../../shared/src/usage/UsageView.tsx', import.meta.url), 'utf8');
const sharedIndexSource = readFileSync(new URL('../../shared/src/index.ts', import.meta.url), 'utf8');
const perfLineChartSource = readFileSync(new URL('../../shared/src/components/PerfLineChart.tsx', import.meta.url), 'utf8');
const appLayoutSource = readFileSync(new URL('../../app/src/Layout.tsx', import.meta.url), 'utf8');
const appUsagePageSource = readFileSync(new URL('../../app/src/UsagePage.tsx', import.meta.url), 'utf8');

const entrySource = readFileSync(new URL('./main.tsx', import.meta.url), 'utf8');

it('loads shared style modules before admin styles', () => {
  expect(entrySource).toMatch(/import sharedStyles from '@hub\/shared\/styles\.module\.css';\nimport adminStyles from '\.\/index\.module\.css';/);
});

describe('shared instant tooltips', () => {
  it('uses body typography with no opening animation and mounts in both SPAs', () => {
    const tooltip = tooltipStyles.match(/\.tooltip\s*\{([^}]+)\}/)?.[1] ?? '';
    for (const rule of ['font-family: var(--sans)', 'font-size: var(--font-body)', 'line-height: var(--lh-body)', 'transition: none', 'animation: none']) {
      expect(tooltip).toContain(rule);
    }
    for (const entry of ['./main.tsx', '../../app/src/main.tsx']) {
      expect(readFileSync(new URL(entry, import.meta.url), 'utf8')).toContain('<TooltipLayer />');
    }
  });
});
const sharedUsageCopySource = readFileSync(new URL('../../shared/src/usage/defaults.ts', import.meta.url), 'utf8');

describe('shared form styles', () => {
  it('styles text inputs that rely on the HTML default type', () => {
    expect(sharedStyles).toContain('input:not([type])');
  });
});

describe('LLM usage & settings — request performance', () => {

  it('renders one per-request scatter panel per metric (no stat selector, no perf-local model selector)', () => {
    // Four scatter panels: the stat (avg/p95/p99) selector was removed
    // together with the line charts, and the section has no model selector
    // of its own — it follows the page-level range/model/key selectors.
    expect(sharedUsageViewSource).toContain('<PerfScatter');
    expect(sharedUsageViewSource).toContain("'prefill' as const");
    expect(sharedUsageViewSource).toContain("'decode' as const");
    expect(sharedUsageViewSource).toContain("'ttft' as const");
    expect(sharedUsageViewSource).toContain("'e2e' as const");
    expect(sharedUsageViewSource).toContain('visiblePerfModels = [...new Set(perfPoints.map');
    expect(sharedUsageViewSource).not.toContain('setPerfStat');
    expect(sharedUsageViewSource).not.toContain('perfStat');
    expect(sharedUsageViewSource).not.toContain('usage-filter-perf-model');
    expect(sharedUsageViewSource).not.toContain('setPerfModel');
  });

  it('lays out the performance grid 2×2: prefill+decode row, ttft+e2e row', () => {
    expect(usageStyles).toContain('.root :global(.usage-perf-grid) { display: grid; gap: 24px; }');
    expect(usageStyles).toMatch(/@media \(min-width: 1200px\) \{[\s\S]*?\.root :global\(\.usage-perf-grid\) \{ grid-template-columns: 1fr 1fr; \}/);
    // Prefill panel precedes the decode panel in the section DOM.
    expect(sharedUsageViewSource.indexOf("'prefill' as const")).toBeLessThan(
      sharedUsageViewSource.indexOf("'decode' as const"));
    expect(usageStyles).not.toContain('.usage-perf-e2e');
    expect(adminStyles).not.toContain('.perf-analytics-grid');
    expect(adminStyles).not.toContain('.perf-e2e-panel');
  });

  it('keeps every perf panel caption a fixed two-line block (clamped)', () => {
    // Short and long copy must occupy the same vertical space so the
    // charts below the headings start at the same offset in every panel.
    expect(usageStyles).toContain('.root :global(.usage-panel-header .usage-section-caption) {');
    expect(usageStyles).toMatch(/-webkit-line-clamp: 2;/);
    expect(usageStyles).toMatch(/min-height: calc\(2 \* var\(--lh-body\) \* var\(--font-meta\)\);/);
    expect(usageStyles).toMatch(/max-height: calc\(2 \* var\(--lh-body\) \* var\(--font-meta\)\);/);
  });

  it('ships the shared PerfLineChart with instant tips and hollow no-data markers', () => {
    expect(sharedIndexSource).toContain("export { PerfLineChart, perfCellValue, perfLineGeometry, perfMaxY } from './components/PerfLineChart';");
    expect(perfLineChartSource).toContain('useChartTip');
    expect(perfLineChartSource).toContain('<ChartTipLayer');
    expect(perfLineChartSource).toContain('fill="none"');
    expect(perfLineChartSource).toContain("'no data'");
    expect(perfLineChartSource).not.toContain('<title>');
  });
});

describe('provider detail layout styles', () => {
  it('keeps the state badge and provider settings control in the primary rail', () => {
    expect(adminUIStyles).toMatch(/\.statusBadge \{[\s\S]*min-width: 120px;/);
    // Both classes occur on combined provider badges; baseline order intentionally keeps .1em.
    expect(adminUIStyles).toMatch(/\.extraState\.statusBadge \{ letter-spacing: \.1em; \}/);
    expect(diagnosticsStyles).toContain('.provider-settings-trigger');
    expect(diagnosticsStyles).toMatch(/\.provider-settings-trigger \{[\s\S]*border: 0;/);
    expect(diagnosticsStyles).toMatch(/\.provider-detail-primary \{[\s\S]*align-items: center;/);
    expect(diagnosticsStyles).toMatch(/\.provider-detail-primary \{[^}]*grid-template-columns: 180px 24px minmax\(120px, max-content\);/);
    expect(diagnosticsStyles).toMatch(/\.provider-detail-primary strong \{[\s\S]*min-width: 180px;/);
    expect(adminUIStyles).toContain('.adminLoading');
    expect(adminUIStyles).toContain('.adminLoadingPanel');
    expect(diagnosticsSource).toContain('className="provider-settings-trigger"');
    expect(adminStyles).not.toContain('.provider-detail-state');
    expect(adminStyles).not.toContain('.provider-detail-meta');
    expect(adminStyles).not.toContain('.provider-detail-url');
    expect(adminStyles).not.toContain('.provider-detail-primary-copy');
    expect(llmCatalogSource).not.toContain('provider-detail-primary-copy');
    expect(diagnosticsSource).toContain('<strong>{provider.name}</strong>');
    expect(dashboardSource).toContain('readProviderDiagnosticsCache');
    expect(dashboardSource).toContain('writeProviderDiagnosticsCache');
    expect(dashboardSource).toContain("verifying ? 'Pinging…' : 'Ping'");
    expect(dashboardSource).not.toContain("verifying ? 'Waiting…' : 'Verify'");
    expect(usageCatalogSource).toContain('api.listKeys().then');
    // ServiceCatalog's embedded ComfyUI section must retain the shared layout classes.
    expect(serviceCatalogSource).not.toContain('className="extra-section-head"');
    expect(serviceCatalogSource).not.toContain('className="extra-section-tools"');
    expect(llmCatalogSource).toContain('Updated: ${');
    expect(llmCatalogSource).not.toContain('Last checked');
    expect(usageCatalogSource).toContain('Token totals, daily usage, and request performance for LLM providers.');
    expect(llmCatalogSource).not.toContain('Loading endpoints…');
    expect(llmCatalogSource).not.toContain('endpoint-enabled-help');
    expect(adminStyles).not.toContain('.toggle-row');
    expect(dashboardSource).toContain("load('keys', api.listKeys");
    expect(dashboardSource).toContain('Loading API keys…');
    expect(dashboardSource).toContain('loading={providersLoading}');
  });
});

describe('admin settings labels', () => {
  it('uses Providers and Usage as separate navigation destinations', () => {
    expect(layoutSource).toContain("label: 'Providers'");
    expect(layoutSource).toContain("label: 'Usage'");
    expect(layoutSource).not.toContain("label: 'LLM usage & settings'");
    expect(layoutSource).not.toContain("label: 'Extra settings'");
  });

  it('uses shared band tabs for the provider categories and usage catalog', () => {
    expect(providersCatalogSource).toContain('<SquareTabs');
    expect(providersCatalogSource).toContain("label: 'LLM'");
    expect(providersCatalogSource).toContain("label: 'Extra'");
    expect(providersCatalogSource).toContain('<ServiceCatalog');
    expect(usageCatalogSource).toContain('<SquareTabs');
    expect(usageCatalogSource).toContain('<UsageView');
    expect(llmCatalogSource).not.toContain('role="tablist"');
    expect(serviceCatalogSource).not.toContain('<SquareTabs');
  });


  it('keeps delegated ComfyUI plugin management inside API key settings', () => {
    expect(dashboardSource).toContain('Manage shared ComfyUI plugins');
    expect(dashboardSource).toContain("'comfyui.plugins.manage'");
    expect(dashboardSource).toContain('I understand this changes the shared ComfyUI runtime');
    expect(dashboardSource).toContain('Authentication is disabled; all provider access and capabilities are granted.');
    expect(dashboardStyles).toMatch(/\.keyEnabledRow \{[^}]*display: flex;/);
    expect(dashboardStyles).toMatch(/\.comfyPermissionCard \{[^}]*border-top: 1px solid var\(--border\);/);
    expect(dashboardSource).toContain('Manage shared ComfyUI models');
  });
});

describe('provider extras and preflight layout', () => {
  it('uses a responsive full-width card grid and omits the preflight corner accent', () => {
    expect(adminUIStyles).toContain('.extraFormWide { width: 100%; max-width: none; grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(adminStyles).not.toContain('.preflight-console::after');
  });
});

describe('admin appearance control', () => {
  it('keeps the app-matched light/dark switch and palette wired into the topbar', () => {
    expect(layoutSource).toContain("import { AppearanceToggle } from './AppearanceSwitch';");
    expect(layoutSource).toContain("import { useAppearance } from './theme';");
    expect(layoutSource).toContain('Toggle light/dark appearance');
    expect(appearanceSource).toContain('role="switch"');
    expect(appearanceSource).toContain('aria-checked={isDark}');
    expect(appearanceSource).toContain('${styles.root} appearance-toggle');
    expect(themeSource).toContain("ai-proxy-hub.admin.appearance");
    expect(themeSource).toContain("'(prefers-color-scheme: light)'");
    expect(themeSource).toContain("'--accent-soft': '#f5dce8'");
    expect(adminStyles).toContain(":root[data-admin-appearance='light']");
    expect(appearanceStyles).toContain(':global(.appearance-toggle)');
    expect(appearanceStyles).toContain('width: 48px');
    expect(appearanceStyles).toContain('height: 30px');
    expect(appearanceStyles).toContain(":global(.appearance-toggle[aria-checked='false'] .appearance-knob)");
  });
});

describe('global API-key name visibility control', () => {
  it('uses a persisted visible-by-default context and SVG eye switch', () => {
    expect(layoutSource).toContain("import { ApiKeyNameVisibilityProvider, useApiKeyNameVisibility } from './apiKeyNameVisibility';");
    expect(layoutSource).toContain('<ApiKeyNameVisibilityProvider>');
    expect(layoutSource).toContain('<ApiKeyNameVisibilitySwitch');
    expect(visibilitySource).toContain("ai-proxy-hub.admin.api-key-names-visible");
    expect(visibilitySource).toContain('return true;');
    expect(visibilitySource).toContain('MASKED_API_KEY_NAME');
    expect(visibilitySwitchSource).toContain('role="switch"');
    expect(visibilitySwitchSource).toContain('aria-checked={showKeyNames}');
    expect(visibilitySwitchSource).toContain('<svg');
    // Icon-button form (DESIGN §4): a native button, not a KnobSwitch.
    expect(visibilitySwitchSource).toContain('type="button"');
    expect(visibilitySwitchSource).toContain('className={styles.toggle}');
    expect(visibilitySwitchSource).not.toContain('KnobSwitch');
    expect(visibilitySwitchStyles).toMatch(/\.toggle \{[\s\S]*border-radius: 50%;/);
    expect(visibilitySwitchStyles).toContain('.toggle:hover { color: var(--accent); border-color: var(--accent); }');
    expect(visibilitySwitchStyles).toContain('.toggle:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }');
    expect(dashboardSource).toContain('displayName(k.name)');
    expect(usageCatalogSource).toContain('displayName(key.name)');
    expect(comfyuiOperationsSource).toContain('displayName(job.apiKeyName)');
  });
});

describe('sidebar glyphs', () => {
  it('keeps every app and admin sidebar glyph at three characters or fewer', () => {
    const glyphs = [layoutSource, appLayoutSource]
      .flatMap((source) => [...source.matchAll(/glyph:\s*['"]([^'"]+)['"]/g)])
      .map((match) => match[1]);

    expect(glyphs.length).toBeGreaterThan(0);
    for (const glyph of glyphs) {
      expect([...glyph].length, `sidebar glyph "${glyph}" is too long`).toBeLessThanOrEqual(3);
    }
  });
});

describe('ComfyUI monitoring status copy', () => {
  it('explains missing telemetry without exposing internal host names', () => {
    expect(dashboardModelSource).toContain('Monitoring unavailable');
    expect(hardwareMonitorSource).toContain('Realtime');
    expect(hardwareMonitorSource).toContain('History');
    expect(hardwareMonitorSource).toContain('No hardware targets configured');
    expect(hardwareMonitorSource).toContain('Hardware target breakdown');
    expect(hardwareMonitorSource).not.toContain('function SummaryCards(');
    expect(hardwareMonitorSource).toContain('Average GPU utilization');
    expect(hardwareMonitorSource).toContain('GPU usage (%/W)');
    expect(hardwareMonitorSource).not.toContain('Physical telemetry and independently collected engine metrics.');
    expect(hardwareMonitorSource).toContain('}°C');
    expect(hardwareMonitorSource).not.toContain(' °C');
    expect(hardwareMonitorSource).not.toContain('targets reporting');
    expect(hardwareMonitorSource).not.toContain('hardware-coverage-banner');
    expect(hardwareMonitorSource).not.toContain('ComfyUI attributed VRAM');
    expect(hardwareMonitorSource).not.toContain('Other GPU processes');
    expect(hardwareMonitorSource).not.toContain('ComfyUI container');
    expect(hardwareMonitorSource).not.toContain('/admin/api/comfyui/');
    expect(hardwareMonitorSource).toContain('<SquareTabs');
    expect(hardwareMonitorSource).not.toContain('hardware-monitor-controls');
    expect(layoutSource).toMatch(/key={`\$\{hardwareRefresh\.at\}/);
    expect(refreshDiscStyles).toContain('.disc');
    expect(refreshDiscStyles).toContain('@keyframes hw-disc-drain');
    expect(refreshDiscStyles).toContain('@keyframes hw-disc-tone');
    expect(refreshDiscStyles).not.toContain('.hw-refresh-disc.is-warn');
    expect(refreshDiscStyles).not.toContain('.hw-refresh-disc.is-error');
    expect(adminStyles).not.toContain('.hardware-coverage-banner');
    expect(hardwareStyles).toContain('.hw-temp');
    // The mode switch stays visible while locked, and locked means grey, never the live accent.
    const lockedSwitch = hardwareStyles.match(/\.hardware-mode-choice \.MuiToggleButton-root\.Mui-disabled \{([^}]+)\}/)?.[1] ?? '';
    expect(lockedSwitch).toContain('color: var(--muted)');
    const lockedSelected = hardwareStyles.match(/\.MuiToggleButton-root\.Mui-disabled\.Mui-selected \{([^}]+)\}/)?.[1] ?? '';
    expect(lockedSelected).not.toContain('--accent');
    // A single fixed box and divider, instead of MUI's overlapping borders that flicker.
    expect(hardwareStyles).toMatch(/\.hardware-mode-control \{[^}]*border:1px solid var\(--border\);/);
    expect(hardwareStyles).toMatch(/\.hardware-mode-choice \.MuiToggleButton-root \{[^}]*border: none !important;/);
    expect(hardwareStyles).toMatch(/\.MuiToggleButton-root \+ \.MuiToggleButton-root \{ border-left: 1px solid var\(--border\) !important; }/);
    expect(adminStyles).not.toContain('.hardware-view-tabs');
    expect(comfyuiOperationsSource).not.toContain('Hardware Monitor');
    expect(comfyuiOperationsSource).not.toContain('Shared plugins');
    expect(comfyuiOperationsSource).not.toContain('Plugin audit');
    expect(comfyuiOperationsSource).toContain('Shared model store');
    expect(comfyuiOperationsSource).toContain('comfyuiModelDownloads');
    expect(comfyuiOperationsSource).toContain('comfyuiModelDownloadCancel');
    expect(comfyuiOperationsSource).toContain('JOB_PAGE_SIZE');
    expect(comfyuiOperationsSource).toContain('<ComfyUIModelStore');
    expect(comfyuiOperationsSource).not.toContain('function DownloadTable');
    expect(sharedModelStoreSource).toContain('onDeleteModel');
    expect(sharedModelStoreSource).toContain('onCancelDownload');
    expect(comfyuiOperationsSource).not.toContain('Whole GPU');
    expect(comfyuiOperationsSource).not.toContain('Server host');
    expect(comfyuiOperationsStyles).toContain('.panel');
    expect(comfyuiOperationsStyles).toContain('.statusStrip');
    expect(comfyuiOperationsStyles).toContain('.jobDetail');
    expect(comfyuiOperationsStyles).not.toContain('.comfyui-sparkline');
    expect(comfyuiOperationsSource).not.toMatch(/Rebecca/i);
    expect(comfyuiOperationsSource).toContain('ComfyUI admin');
    expect(comfyuiOperationsSource).toContain('styles.statusStrip');
    expect(comfyuiOperationsSource).not.toContain('comfyui-metric-grid');
    expect(adminStyles).not.toContain('.comfyui-status-strip');
  });
});

describe('admin service preflight', () => {
  it('renders the SQL-backed live suite with traffic lights and hover/focus reasons', () => {
    expect(layoutSource).not.toContain('Run preflight');
    expect(layoutSource).not.toContain('PreflightPanel');
    expect(dashboardSource).toContain('api.watchPreflight');
    expect(preflightSource).toContain('Run preflight');
    expect(preflightSource).toContain('Running available branches in parallel');
    expect(preflightSource).toContain('Retry');
    expect(dashboardSource).toContain('api.retryPreflight');
    expect(preflightSource).toContain('preflight-tree-group');
    expect(preflightSource).toContain('role="tooltip"');
    expect(preflightSource).toContain('tabIndex={0}');
    expect(preflightStyles).toContain('.preflight-console');
    expect(preflightStyles).toMatch(/\.preflight-console \{[^}]*flex:0 0 auto;[^}]*\}/);
    expect(preflightStyles).toContain('.preflight-tree-row');
    expect(preflightStyles).toContain('.preflight-tree-action');
    expect(preflightStyles).toContain('.preflight-retry');
    expect(preflightStyles).toContain('.preflight-tree-children');
    expect(preflightStyles).toContain('@keyframes preflight-row-in');
    expect(preflightStyles).toContain('.preflight-light-pass');
    expect(preflightStyles).toContain('.preflight-light-warning');
    expect(preflightStyles).toContain('.preflight-light-fail');
    expect(preflightStyles).toContain('.preflight-light-skipped');
    expect(preflightStyles).toContain('.preflight-light-wrap:hover .preflight-tooltip');
    expect(preflightStyles).toContain('.preflight-light-wrap:focus .preflight-tooltip');
  });

  it('configures quick or full coverage per provider before a run starts', () => {
    expect(coverageSource).toContain('Service preflight coverage');
    expect(coverageSource).toContain("'self-host': 'full'");
    expect(coverageSource).toContain("'openai-codex': 'quick'");
    expect(dashboardSource).toContain('DEFAULT_PREFLIGHT_PROFILES');
    expect(dashboardSource).toContain('preflightProviders');
    expect(dashboardSource).not.toContain('Near-limit context');
    expect(dashboardSource).toContain('api.startPreflight(profiles');
  });

  it('provides an accessible collapsible preflight detail tree', () => {
    expect(preflightSource).toContain("aria-controls=\"preflight-details\"");
    expect(preflightSource).toContain('aria-expanded={detailsExpanded}');
    expect(preflightSource).toContain("detailsExpanded ? 'Hide details' : 'Show details'");
    expect(preflightSource).toContain('hidden={!detailsExpanded}');
    expect(preflightSource).toContain('setDetailsExpanded(true)');
    expect(preflightSource).toContain('className="preflight-tree-toggle"');
    expect(preflightSource).toContain('aria-controls={childrenId}');
    expect(preflightSource).toContain('aria-expanded={expanded}');
    expect(preflightSource).toContain('hidden={!expanded}');
    expect(preflightSource).toContain('className="preflight-tree-root-toggle"');
    expect(preflightSource).toContain("aria-label={`${expanded ? 'Collapse' : 'Expand'} ${group} checks`}");
    expect(preflightSource).toContain('aria-label={`${group} result counts`}');
    expect(preflightSource).toContain('{counts.pass} pass');
    expect(preflightSource).toContain('{counts.fail} fail');
    expect(preflightStyles).toContain('.preflight-tree-toggle');
    expect(preflightStyles).toContain('.preflight-tree-root-toggle');
    expect(preflightStyles).toContain('.preflight-tree-root-summary');
  });

  it('uses compact typography for dense preflight result rows', () => {
    expect(preflightStyles).toMatch(/\.preflight-tree-row strong \{[^}]*font-size:var\(--font-data\);/);
  });
});
describe('admin section headers', () => {
  it('flattens section headers to margin: 0 (the gap owns the rhythm)', () => {
    expect(adminUIStyles).toMatch(/\.sectionHeader \{ margin: 0; \}/);
  });
});
describe('admin level-1 page rhythm (DESIGN §1)', () => {
  it('strips the old ad-hoc level-1 self-margins', () => {
    expect(adminStyles).not.toContain('.comfyui-operations {');
    expect(adminStyles).not.toContain('.provider-detail-header { margin-top: 28px; }');
    expect(adminStyles).not.toContain('.extra-usage-stats {');
    expect(adminStyles).not.toContain('margin: 0 0 18px');
    expect(adminStyles).not.toContain('margin: 0 0 24px');
    expect(adminStyles).not.toContain('margin-bottom: 20px');
    expect(adminStyles).not.toContain('margin:0 0 32px');
  });
  it('re-creates the panel header micro-gap internally', () => {
    expect(usageStyles).toContain('.root :global(.usage-perf-panel) { display: grid; gap: 8px; min-width: 0; grid-template-rows: max-content 1fr; }');
  });
});

describe('admin usage page', () => {
  it('no longer renders the Usage by model table (the pie + daily chart cover it)', () => {
    expect(llmCatalogSource).not.toContain('UsageByModelTable');
    expect(llmCatalogSource).not.toContain('usage-model-table-panel');
    expect(llmCatalogSource).not.toContain('Usage by model');
  });
});

describe('admin usage template copy', () => {
  it('renders the shared canonical copy instead of keeping a local strings block', () => {
    // Shared-layer rule (spec 46): the template's English copy is owned by
    // web/shared/src/usage/defaults.ts (USAGE_STRINGS). The admin SPA imports
    // and uses it verbatim; the user app's dictionary is kept in parity with
    // it by web/app/src/i18n/dict.test.ts. A second admin-side copy is what
    // let RANGE vs PERIOD drift between the two consumers.
    expect(sharedIndexSource).toContain("export { USAGE_STRINGS } from './usage/defaults';");
    expect(usageCatalogSource).toContain('USAGE_STRINGS,');
    expect(usageCatalogSource).toContain('strings={USAGE_STRINGS}');
    expect(llmCatalogSource).not.toMatch(/: UsageStrings = \{/);
    expect(sharedUsageCopySource).toContain("requests: 'Requests'");
    expect(sharedUsageCopySource).toContain("input: 'Input tokens'");
    expect(sharedUsageCopySource).toContain("output: 'Output tokens'");
    expect(sharedUsageCopySource).toContain("cacheRead: 'Cache read'");
    expect(sharedUsageCopySource).toContain("cost: 'Cost'");
    expect(sharedUsageCopySource).toContain("stream: 'Stream'");
    expect(sharedUsageCopySource).toContain("requestsRate: 'REQ / SR'");
    expect(sharedUsageCopySource).toContain("1: 'Last 24 hours'");
    expect(sharedUsageCopySource).toContain("period: 'Range'");
  });
});

describe('shared usage layer — both consumers wired', () => {
  it('the user app wires the full shared template (perf endpoint + section captions)', () => {
    // Shared-layer rule (spec 46): a usage-page feature that only one
    // consumer renders is review-blockable; the user app must wire the
    // request-performance section and every section caption.
    expect(appUsagePageSource).toContain('<UsageView');
    expect(appUsagePageSource).toContain('surface={surface}');
    expect(appUsagePageSource).toContain('/api/usage/perf');
    expect(appUsagePageSource).toContain('sectionCaptions:');
    expect(appUsagePageSource).toContain('perf: {');
  });

  it('the shared template requires the perf loader and perf/section copy in types', () => {
    const sharedTypesSource = readFileSync(new URL('../../shared/src/usage/types.ts', import.meta.url), 'utf8');
    expect(sharedTypesSource).toContain('perf(scope: UsageScope): Promise<PerfStatsResponse | null>;');
    expect(sharedTypesSource).not.toContain('perf?(scope: UsageScope)');
    expect(sharedTypesSource).toContain('perf: UsagePerfStrings;');
    expect(sharedTypesSource).toContain('sectionCaptions: { daily: string; byModel: string; perf: string };');
  });
});

describe('shared usage template layout', () => {
  it('keeps the CSS-Module pager from flex-growing inside the usage panel', () => {
    expect(usageStyles).toContain('.root :global(.usage-panel-body [data-usage-pager]) { flex: 0 0 auto; }');
  });

  it('lays the usage selectors out on one horizontal wrapping row', () => {
    expect(usageStyles).toContain('.root :global(.usage-filters) { display: flex; flex-wrap: wrap; gap: 12px 16px; }');
    expect(usageStyles).toContain('.root :global(.usage-filter) { display: flex; flex-direction: column; gap: 4px; min-width: 0; }');
    expect(usageStyles).toMatch(/@media \(max-width: 768px\) \{[\s\S]*?\.root :global\(\.usage-filter\) \{ flex: 1 1 auto; \}/);
    // The admin SPA no longer keeps its own filter-bar styles.
    expect(adminStyles).not.toContain('.usage-selector-bar');
    expect(adminStyles).not.toContain('.usage-inline-select');
  });

  it('owns the request-card success-rate color states in the shared sheet', () => {
    expect(sharedStyles).toContain('--font-usage-number: 20px;');
    expect(usageStyles).toContain('.root :global(.usage-card .value.usage-card-value-inline) { display: flex; align-items: baseline; gap: 8px; white-space: nowrap; font-size: var(--font-usage-number); }');
    expect(sharedStyles).toContain('--font-usage-rate: 14px;');
    expect(usageStyles).toContain('.root :global(.usage-card-success-separator) { color: var(--muted); font-size: var(--font-usage-rate); }');
    expect(usageStyles).toContain('.root :global(.usage-card-success-inline) { font-weight: 700; font-size: var(--font-usage-rate); }');
    expect(usageStyles).toContain('.root :global(.usage-card-success-ok) { color: var(--ok); }');
    expect(usageStyles).toContain('.root :global(.usage-card-success-warning) { color: var(--warning); }');
    expect(usageStyles).toContain('.root :global(.usage-card-success-error) { color: var(--error); }');
    expect(usageStyles).toContain('.root :global(.usage-card-success-none) { color: var(--muted); }');
  });

  it('sits daily usage and model share two-up at wide widths and stacked below', () => {
    expect(usageStyles).toContain('.root :global(.usage-sections) { display: grid; grid-template-columns: 1fr; }');
    expect(usageStyles).toMatch(/@media \(min-width: 1200px\) \{[\s\S]*?\.root :global\(\.usage-sections\) \{ grid-template-columns: 1fr 1fr; column-gap: 20px; \}/);
    expect(adminStyles).not.toContain('.usage-analytics-');
  });

  it('pins the panel header row at content height so the stretched card cannot inflate it (title alignment)', () => {
    expect(usageStyles).toMatch(/\.root :global\(\.usage-perf-panel\) \{[^}]*grid-template-rows: max-content 1fr;/);
    expect(usageStyles).toContain('.root :global(.usage-panel-header) { display: flex; flex-direction: column; gap: 4px; }');
  });

  it('keeps the stretched-card surplus live — the plot row fills, the legend stays', () => {
    expect(usageStyles).toContain(':global(.usage-perf-panel) [data-chart-grid] { height: 100%; min-height: 220px; max-height: 280px; }');
  });
});

describe('API key settings responsive layout', () => {
  it('keeps the dialog actions visible while its settings scroll', () => {
    expect(adminStyles).toMatch(/\[data-modal\]:has\(\[data-admin-settings-list\]\) \{[^}]*max-height: calc\(100dvh - 24px\);[^}]*display: flex;[^}]*flex-direction: column;/);
    expect(adminStyles).toMatch(/\[data-modal\]:has\(\[data-admin-settings-list\]\) \[data-admin-settings-list\] \{[^}]*min-height: 0;[^}]*overflow-y: auto;/);
  });

  it('lets the dialog grow up to four cards across', () => {
    expect(adminStyles).toMatch(/\[data-modal\]:has\(\[data-admin-settings-list\]\) \{[^}]*width: calc\(100vw - 32px\);[^}]*max-width: 608px;/);
  });

  it('selects two to four card columns by available group width', () => {
    expect(providerSummaryStyles).toMatch(/\.access \{[^}]*display: grid;[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    expect(providerSummaryStyles).toMatch(/@container \(min-width: 494px\) \{[^}]*\.access \{[^}]*repeat\(3, minmax\(0, 1fr\)\)/);
    expect(providerSummaryStyles).toMatch(/@container \(min-width: 558px\) \{[^}]*\.access \{[^}]*repeat\(4, minmax\(0, 1fr\)\)/);
  });

  it('uses full-width horizontal provider rows on narrow screens', () => {
    expect(providerSummaryStyles).toMatch(/@media \(max-width: 479\.98px\) \{[\s\S]*?\.access \.item \{[^}]*width: 100%;/);
    expect(providerSummaryStyles).toMatch(/\.access \.main \{[^}]*display: flex;[^}]*justify-content: space-between;/);
  });
});

describe('provider status strip layout', () => {
  it('uses full-width horizontal dashboard rows only on narrow screens', () => {
    expect(providerSummaryStyles).toMatch(/@media \(max-width: 479\.98px\) \{[\s\S]*?\[data-provider-group\] \.item \{[^}]*width: 100%;/);
    expect(providerSummaryStyles).toMatch(/@media \(max-width: 479\.98px\) \{[\s\S]*?\[data-provider-group\] \.main \{[^}]*display: flex;[^}]*justify-content: space-between;/);
    expect(providerSummaryStyles).toMatch(/@media \(max-width: 479\.98px\) \{[\s\S]*?\[data-provider-group\] \.name \{[^}]*text-align: left;/);
  });

  it('lays the strip out horizontally: label above its dot, one item per provider', () => {
    expect(providerSummaryStyles).toMatch(/\.compact \{[^}]*display: flex/);
    expect(providerSummaryStyles).toMatch(/\.compact \{[^}]*flex-wrap: wrap/);
    expect(providerSummaryStyles).toMatch(/\.main \{[^}]*grid-template-rows: 2\.6em auto/);
    expect(providerSummaryStyles).toMatch(/\.main \{[^}]*justify-items: center/);
  });

  it('drops the old vertical row strip and its dead help rules', () => {
    expect(adminStyles + providerSummaryStyles).not.toContain('.provider-status-summary-row');
    expect(adminStyles + providerSummaryStyles).not.toContain('.compact .provider-status-badge');
    expect(adminStyles + providerSummaryStyles).not.toContain('.provider-summary-meta');
    expect(adminStyles + providerSummaryStyles).not.toContain('.provider-summary-actions');
  });

  it('boxes every entry and wraps long provider labels without an ellipsis', () => {
    expect(providerSummaryStyles).toMatch(/\.item \{[^}]*width: 132px;/);
    expect(providerSummaryStyles).toMatch(/\.main \{[^}]*min-height: 84px;/);
    expect(providerSummaryStyles).toMatch(/\.item \{[^}]*border: 1px solid var\(--border\);/);
    expect(providerSummaryStyles).toMatch(/\.item \.name \{[^}]*white-space: normal;/);
    expect(providerSummaryStyles).not.toMatch(/\.item \.name \{[^}]*text-overflow: ellipsis;/);
    expect(providerSummaryStyles).toMatch(/\.item\[data-enabled="false"\] \.name \{[^}]*opacity: \.5;/);
  });
});

describe('usage pie composition', () => {
  it('seats the pie in the middle of whatever room its box has', () => {
    expect(usagePieStyles).toMatch(/\.pie \{[^}]*min-height: 100%;/);
    expect(usagePieStyles).toMatch(/\.pie \{[^}]*align-content: center;/);
    expect(usagePieStyles).toMatch(/\.pie \{[^}]*justify-content: center;/);
  });
});

it('keeps dashboard metric tooltip styles feature-owned', () => {
  expect(dashboardSource).toContain('styles.metricTrigger');
  expect(dashboardStyles).toContain('.metricTrigger:hover .metricTooltip');
  expect(adminStyles).not.toContain('.metric-with-tooltip');
});
