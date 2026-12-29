// @vitest-environment jsdom
import { act, cleanup, fireEvent, render as renderUI, screen, waitFor, within } from '@testing-library/react';
import { TooltipLayer } from '@hub/shared';
import type { ReactNode } from 'react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HardwareTopologyResponse } from './api';
import deviceStyles from './components/InferenceDeviceCard.module.css';
import hardwareStyles from './pages/HardwareMonitor.module.css';
import { readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import {
  HARDWARE_RANGES,
  HardwareMonitor,
  canonicalHardwareSelectors,
  historyWindow,
} from './pages/HardwareMonitor';

const mocks = vi.hoisted(() => ({
  topology: vi.fn(),
  status: vi.fn(),
  metrics: vi.fn(),
  control: vi.fn(),
  engineEnrollments: vi.fn(),
  createEngineEnrollment: vi.fn(),
  revokeEngineEnrollment: vi.fn(),
}));

function render(ui: ReactNode) {
  return renderUI(<>{ui}<TooltipLayer /></>);
}
function CurrentPath() { return <output data-testid="route-path">{useLocation().pathname}</output>; }

vi.mock('./api', async (importOriginal) => {
  const original = await importOriginal<typeof import('./api')>();
  return {
    ...original,
    api: {
      ...original.api,
      hardwareTopology: mocks.topology,
      hardwareStatus: mocks.status,
      hardwareMetrics: mocks.metrics,
      hardwareControl: mocks.control,
      engineEnrollments: mocks.engineEnrollments,
      createEngineEnrollment: mocks.createEngineEnrollment,
      revokeEngineEnrollment: mocks.revokeEngineEnrollment,
    },
  };
});

const topology: HardwareTopologyResponse = {
  enabled: true,
  groups: [
    { id: 'rebecca', label: 'Rebecca', kind: 'standalone' },
    { id: 'spark-cluster', label: 'Spark cluster', kind: 'cluster' },
  ],
  targets: [
    { id: 'rebecca', label: 'Rebecca', groupId: 'rebecca', role: 'Standalone host', filesystems: ['/'] },
    { id: 'spark', label: 'Spark · worker', groupId: 'spark-cluster', role: 'vLLM rank 1', filesystems: ['/'] },
    { id: 'spark2', label: 'Spark 2 · head', groupId: 'spark-cluster', role: 'vLLM rank 0 / HTTP head', filesystems: ['/'] },
  ],
  endpoints: [],
};

function metricCoverage(state = 'complete') {
  return { reported: 1, temporarilyFailed: 0, unsupported: 0, notApplicable: 0, total: 1, state };
}

function summary(overrides: Record<string, unknown> = {}) {
  return {
    availability: { freshTargets: 1, selectedTargets: 1 },
    load: { load1: 5, load5: 4, load15: 3, logicalCores: 20, normalized1: 0.25, coverage: metricCoverage() },
    cpu: { utilizationPercent: 50, coverage: metricCoverage() },
    memory: { usedBytes: 60, totalBytes: 100, utilizationPercent: 60, architecture: 'unified', coverage: metricCoverage() },
    storage: { usedBytes: 70, totalBytes: 100, utilizationPercent: 70, coverage: metricCoverage() },
    acceleratorMemory: { usedBytes: null, totalBytes: null, utilizationPercent: null, coverage: metricCoverage('not-applicable') },
    power: { drawWatts: 120, limitWatts: null, coverage: metricCoverage() },
    gpu: { utilizationPercent: 45, deviceCount: 1, coverage: metricCoverage() },
    temperature: {
      temperatureC: 68,
      source: { targetId: 'spark', targetLabel: 'Spark · worker', deviceId: 'gpu', deviceLabel: 'NVIDIA GB10' },
      warningC: null,
      criticalC: null,
      coverage: metricCoverage(),
    },
    sensors: {
      cpu: {
        temperatureC: 62,
        warningC: 70,
        criticalC: 85,
        powerDrawWatts: 35,
        temperatureCoverage: metricCoverage(),
        powerCoverage: metricCoverage(),
      },
      gpu: {
        temperatureC: 68,
        powerDrawWatts: 120,
        temperatureCoverage: metricCoverage(),
        powerCoverage: metricCoverage(),
      },
    },
    ...overrides,
  };
}

function target(id: string, label: string) {
  return {
    id,
    label,
    groupId: id === 'rebecca' ? 'rebecca' : 'spark-cluster',
    role: id === 'spark2' ? 'vLLM rank 0 / HTTP head' : id === 'spark' ? 'vLLM rank 1' : 'Standalone host',
    availability: 'fresh',
    collectedAt: 1_800_000_000_000,
    sourceSampledAt: 1_800_000_000_000,
    collectionState: 'ok',
    safeErrorCode: null,
    latestAttempt: { collectedAt: 1_800_000_000_000, state: 'ok', errorCode: null },
    rebootedAt: null,
    snapshot: {
      version: 1,
      sampledAt: 1_800_000_000_000,
      host: { bootId: `${id}-boot`, uptimeSeconds: 3_600 },
      cpu: { logicalCores: 20, utilizationPercent: 50, load1: 5, load5: 4, load15: 3, powerDrawWatts: 35 },
      memory: { architecture: id === 'rebecca' ? 'host-only' : 'unified', usedBytes: 60, totalBytes: 100 },
      filesystems: [{ id: `${id}-root`, label: '/', mountPoint: '/', usedBytes: 70, totalBytes: 100 }],
      accelerators: [{
        id: `${id}-gpu`,
        name: 'NVIDIA GB10',
        supportedFields: ['utilizationPercent', 'temperatureC', 'boardPowerDrawWatts'],
        memoryPool: id === 'rebecca' ? 'dedicated' : 'host-unified',
        memoryUsedBytes: id === 'rebecca' ? 10 : null,
        memoryTotalBytes: id === 'rebecca' ? 20 : null,
        utilizationPercent: 45,
        temperatureC: 68,
        boardPowerDrawWatts: 120,
        boardPowerLimitWatts: null,
      }],
      temperatures: [],
      errors: [],
    },
    summary: summary(id === 'rebecca'
      ? {
        memory: { usedBytes: 60, totalBytes: 100, utilizationPercent: 60, architecture: 'host-only', coverage: metricCoverage() },
        acceleratorMemory: { usedBytes: 10, totalBytes: 20, utilizationPercent: 50, coverage: metricCoverage() },
      }
      : {}),
  };
}

const fleetStatus = {
  enabled: true,
  generatedAt: 1_800_000_000_000,
  scope: { id: 'fleet', label: 'All hardware', kind: 'fleet' },
  coverage: { reportingTargets: 3, selectedTargets: 3, state: 'complete' },
  summary: summary({ availability: { freshTargets: 3, selectedTargets: 3 } }),
  targets: [target('rebecca', 'Rebecca'), target('spark', 'Spark · worker'), target('spark2', 'Spark 2 · head')],
};

function controlSnapshot(operation: { state: string } | null = null) {
  return {
    enabled: false,
    targets: operation
      ? [{ targetId: 'spark2', label: 'Spark 2 · head', enabled: false, observedMode: 'miner-glm',
        ready: true, services: {}, operation, errorCode: null }]
      : [],
  };
}

function point(
  at: number,
  value: number | null,
  acceleratorMemoryPercent: number | null = null,
) {
  return {
    at,
    collection: { attempts: value === null ? 0 : 1, validSamples: value === null ? 0 : 1, availabilityPercent: value === null ? null : 100 },
    metrics: {
      load: { mean: value, peak: value, logicalCores: 20 },
      normalizedLoad: { mean: value === null ? null : value / 20, peak: value === null ? null : value / 20 },
      cpu: { mean: value, peak: value, logicalCores: 20 },
      memory: { usedBytes: value, totalBytes: 100, percent: value, maxUsedBytes: value },
      storage: { usedBytes: value, totalBytes: 100, percent: value, maxUsedBytes: value },
      acceleratorMemory: {
        usedBytes: acceleratorMemoryPercent,
        totalBytes: acceleratorMemoryPercent === null ? null : 100,
        percent: acceleratorMemoryPercent,
        maxUsedBytes: acceleratorMemoryPercent,
      },
      temperature: { max: value, source: null },
      power: { mean: value, peak: value, deviceCount: 1 },
      gpu: { mean: value, peak: value, deviceCount: 1 },
    },
  };
}

function historyResponse(
  scope = 'fleet',
  seriesMode: 'summary-and-targets' | 'summary' | 'targets' = 'summary-and-targets',
  acceleratorMemoryPercent: number | null = null,
) {
  const points = [
    point(1_800_000_000_000, 40, acceleratorMemoryPercent),
    point(1_800_000_015_000, null),
    point(1_800_000_030_000, 60, acceleratorMemoryPercent),
  ];
  const allSeries = [
    { id: scope, kind: 'summary', label: 'Summary', points, rebootMarkers: [] },
    { id: 'target:spark', kind: 'target', targetId: 'spark', label: 'Spark · worker', points, rebootMarkers: [] },
    { id: 'target:spark2', kind: 'target', targetId: 'spark2', label: 'Spark 2 · head', points, rebootMarkers: [{ at: 1_800_000_030_000, targetId: 'spark2', cause: 'unknown' }] },
  ];
  return {
    scope: { id: scope, label: scope === 'group:spark-cluster' ? 'Spark cluster' : 'All hardware', kind: scope.startsWith('group:') ? 'group' : 'fleet' },
    from: 1_800_000_000_000,
    to: 1_800_000_045_000,
    bucketMs: 15_000,
    seriesMode,
    rangeSummary: {
      energy: { estimatedBoardEnergyWh: 2.5, reportingTargets: 3, selectedTargets: 3, state: 'complete' },
    },
    series: seriesMode === 'summary'
      ? allSeries.slice(0, 1)
      : seriesMode === 'targets'
        ? allSeries.slice(1)
        : allSeries,
  };
}

beforeEach(() => {
  mocks.topology.mockReset().mockResolvedValue(topology);
  mocks.status.mockReset().mockResolvedValue(fleetStatus);
  mocks.metrics.mockReset().mockImplementation(async (
    { scope, series }: { scope: string; series: 'summary-and-targets' | 'summary' | 'targets' },
  ) => historyResponse(scope, series));
  mocks.control.mockReset().mockResolvedValue(controlSnapshot());
  mocks.engineEnrollments.mockReset().mockResolvedValue({ enabled: true, enrollments: [] });
  mocks.createEngineEnrollment.mockReset();
  mocks.revokeEngineEnrollment.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('hardware selector helpers', () => {
  it('canonicalizes invalid URL selectors and validates topology scopes', () => {
    expect(canonicalHardwareSelectors(
      new URLSearchParams('view=bad&scope=group:missing&series=bad&range=bad'),
      topology,
    )).toEqual({
      view: 'realtime',
      scope: 'fleet',
      series: 'summary-and-targets',
      range: '24h',
    });
    expect(canonicalHardwareSelectors(
      new URLSearchParams('view=history&scope=group:spark-cluster&series=targets&range=7d'),
      topology,
    )).toEqual({
      view: 'history',
      scope: 'group:spark-cluster',
      series: 'targets',
      range: '7d',
    });
    expect(canonicalHardwareSelectors(new URLSearchParams(), topology, 'history').view).toBe('history');
  });

  it('uses one exact seven-day window for every History chart request', () => {
    expect(HARDWARE_RANGES.map((range) => range.id)).toEqual(['15m', '1h', '6h', '24h', '7d']);
    expect(historyWindow('7d', 2_000_000_000_000)).toEqual({
      from: 2_000_000_000_000 - 7 * 24 * 60 * 60 * 1_000,
      to: 2_000_000_000_000,
    });
  });
});

describe('Hardware Monitor UI', () => {
  it('does not expose mode controls from an old daemon without a service panel', async () => {
    const id = 'engine-ef68f7cb-de2f-4020-9289-f572769ed79b';
    const device = { ...target('rebecca', 'Rebecca'), id };
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    mocks.control.mockResolvedValue({ enabled: true, targets: [{ targetId: id, label: 'Rebecca', enabled: true,
      observedMode: 'strata', ready: true, services: {}, operation: null, errorCode: null,
      modes: ['basalt-comfyui', 'basalt', 'tensorfold', 'strata'].map(name => ({ id: name, label: name, compactLabel: name })) }] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    await waitFor(() => expect(mocks.control).toHaveBeenCalled());
    expect(within(card).queryByRole('button', { name: /tensorfold|basalt/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.queryByRole('button', { name: /tensorfold|basalt/i })).toBeNull();
  });

  it('mints a profile-neutral command, shows the device-reported profile, and restores a failed revoke', async () => {
    mocks.engineEnrollments.mockResolvedValue({ enabled: true, enrollments: [
      { id: 'registered-id', nameHint: '', deviceName: 'Rack Spark', profile: 'spark', usedAt: 120, createdAt: 100, expiresAt: 200, controlEnabled: true },
      { id: 'expired-id', nameHint: 'Old token', deviceName: null, profile: null, usedAt: null, createdAt: 100, expiresAt: 200 },
    ] });
    mocks.createEngineEnrollment.mockResolvedValue({ id: 'new-id', command: 'fixture installer | bash', windowsCommand: 'powershell.exe fixture' });
    mocks.revokeEngineEnrollment.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ ok: true });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const open = await screen.findByRole('button', { name: 'Engine enrollment' });
    expect(mocks.engineEnrollments).not.toHaveBeenCalled();
    fireEvent.click(open);
    const dialog = within(await screen.findByRole('dialog', { name: 'Engine enrollment' }));
    await dialog.findByText('Rack Spark');
    expect(dialog.getByText('spark')).toBeTruthy();
    expect(dialog.getByText('Expired')).toBeTruthy();
    expect(dialog.queryByRole('button', { name: /(?:grant|revoke) mode control/i })).toBeNull();
    expect(dialog.queryByRole('combobox', { name: 'Device profile' })).toBeNull();
    expect(dialog.queryByRole('textbox')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: 'Create enrollment token' }));
    const command = await dialog.findByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' });
    const copy = dialog.getByRole('button', { name: 'Copy command' });
    expect(command.value).toBe('fixture installer | bash');
    expect(command.closest('[data-text-copy]')).toBe(copy.closest('[data-text-copy]'));
    expect(copy.closest('[data-text-copy]')).not.toBeNull();
    expect(dialog.getByRole<HTMLTextAreaElement>('textbox', { name: 'Windows enrollment command' }).value).toBe('powershell.exe fixture');
    expect(dialog.getByRole('button', { name: 'Copy Windows command' })).toBeTruthy();
    expect(dialog.getByText('Both commands share one token. It expires after 24 hours and works once.')).toBeTruthy();
    expect(dialog.queryByText(/DEVICE_COMPAT_HOST|asks for a device name|Tailscale IPv4 address/)).toBeNull();
    expect(mocks.createEngineEnrollment).toHaveBeenCalledWith();
    fireEvent.click(dialog.getByRole('button', { name: 'Unenroll' }));
    const confirmDialog = within(await screen.findByRole('dialog', { name: 'Unenroll device?' }));
    expect(confirmDialog.getByText('Rack Spark')).toBeTruthy();
    expect(mocks.revokeEngineEnrollment).not.toHaveBeenCalled();
    fireEvent.click(confirmDialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Unenroll device?' })).toBeNull();
    expect(mocks.revokeEngineEnrollment).not.toHaveBeenCalled();

    fireEvent.click(dialog.getByRole('button', { name: 'Unenroll' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Unenroll device?' })).getByRole('button', { name: 'Unenroll' }));
    expect(dialog.queryByText('Rack Spark')).toBeNull();
    await dialog.findByRole('alert');
    expect(dialog.getByText('Rack Spark')).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: 'Unenroll' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Unenroll device?' })).getByRole('button', { name: 'Unenroll' }));
    await waitFor(() => expect(mocks.revokeEngineEnrollment).toHaveBeenLastCalledWith('registered-id'));
    expect(dialog.queryByText('Rack Spark')).toBeNull();
  });

  it('shows Step 2 only until the enrollment dialog closes, even while the enrollment is pending', async () => {
    mocks.createEngineEnrollment.mockResolvedValue({ id: 'new-id', command: 'fixture installer | bash' });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const open = await screen.findByRole('button', { name: 'Engine enrollment' });
    fireEvent.click(open);
    const dialog = within(await screen.findByRole('dialog', { name: 'Engine enrollment' }));
    fireEvent.click(await dialog.findByRole('button', { name: 'Create enrollment token' }));
    expect(await dialog.findByRole('textbox', { name: 'Enrollment command' })).toBeTruthy();
    mocks.engineEnrollments.mockResolvedValue({ enabled: true, enrollments: [
      { id: 'new-id', nameHint: 'Pending device', deviceName: null, profile: null,
        createdAt: Date.now(), expiresAt: Date.now() + 60_000, usedAt: null },
    ] });

    fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Engine enrollment' })).toBeNull();
    fireEvent.click(open);
    const reopened = within(await screen.findByRole('dialog', { name: 'Engine enrollment' }));
    expect(await reopened.findByText('Pending device')).toBeTruthy();
    expect(reopened.queryByText('2 · Run one command on the device')).toBeNull();
    expect(reopened.queryByRole('textbox', { name: 'Enrollment command' })).toBeNull();
    expect(mocks.revokeEngineEnrollment).not.toHaveBeenCalled();
  });

  it('does not show a token returned after closing and reopening the enrollment dialog', async () => {
    let finish!: (created: { id: string; command: string }) => void;
    const pending = new Promise<{ id: string; command: string }>((resolve) => { finish = resolve; });
    mocks.createEngineEnrollment.mockReturnValueOnce(pending);
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const open = await screen.findByRole('button', { name: 'Engine enrollment' });
    fireEvent.click(open);
    const dialog = within(await screen.findByRole('dialog', { name: 'Engine enrollment' }));
    fireEvent.click(await dialog.findByRole('button', { name: 'Create enrollment token' }));
    expect(mocks.createEngineEnrollment).toHaveBeenCalledOnce();
    fireEvent.click(dialog.getByRole('button', { name: 'Close' }));
    fireEvent.click(open);
    const reopened = within(await screen.findByRole('dialog', { name: 'Engine enrollment' }));
    await act(async () => { finish({ id: 'late-id', command: 'late fixture installer | bash' }); await pending; });
    expect(reopened.queryByRole('textbox', { name: 'Enrollment command' })).toBeNull();

    mocks.createEngineEnrollment.mockResolvedValueOnce({ id: 'current-id', command: 'current fixture installer | bash' });
    fireEvent.click(reopened.getByRole('button', { name: 'Create enrollment token' }));
    expect((await reopened.findByRole<HTMLTextAreaElement>('textbox', { name: 'Enrollment command' })).value)
      .toBe('current fixture installer | bash');
  });

  it('keeps the lower inference area fixed-height and internally scrollable even when unbound', async () => {
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const cards = await screen.findAllByRole('article', { name: / device$/ });
    for (const card of cards) {
      const area = card.querySelector(`.${deviceStyles['device-inference-area']}`);
      expect(area).not.toBeNull();
      const rule = readFileSync(new NodeURL('./components/InferenceDeviceCard.module.css', import.meta.url), 'utf8').match(/\.surface \.device-inference-area\s*\{([^}]+)\}/)?.[1] ?? '';
      expect(rule).toContain('height: 248px');
      expect(rule).toContain('overflow-y: auto');
      expect(within(area as HTMLElement).getByText('No inference endpoint bound')).toBeTruthy();
    }
  });

  it('places layout controls in the view band without a separate device toolbar row', async () => {
    const { container } = render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    await screen.findByRole('article', { name: 'Rebecca device' });
    const controls = screen.getByRole('group', { name: 'Device layout' });
    expect(controls.closest('.hardware-view-band')).toBeTruthy();
    expect(controls.closest('[role="tablist"]')).toBeNull();
    expect(controls.closest('[data-page-body]')).toBeNull();
    expect(container.querySelector('.hardware-subsection-head')).toBeNull();

    const enroll = screen.getByRole('button', { name: 'Engine enrollment' });
    expect(enroll.closest('.hardware-view-band')).toBeNull();
    expect(enroll.closest('[data-page-body]')).toBeTruthy();
    const card = screen.getByRole('article', { name: 'Rebecca device' });
    expect(enroll.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps Realtime layout and enrollment controls available without targets, but not in History', async () => {
    mocks.topology.mockResolvedValue({ enabled: false, groups: [], targets: [], endpoints: [] });
    render(<MemoryRouter initialEntries={['/hardware?scope=fleet&series=summary-and-targets&range=24h']}>
      <HardwareMonitor />
    </MemoryRouter>);
    await screen.findByText('No hardware targets configured');
    expect(screen.getByRole('group', { name: 'Device layout' }).closest('.hardware-view-band')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Engine enrollment' }).closest('[data-page-body]')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.queryByRole('group', { name: 'Device layout' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Engine enrollment' })).toBeNull();
  });

  it('uses compact icon-only layout buttons and omits hardware details', async () => {
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    expect(card.querySelector('details')).toBeNull();
    for (const name of ['Cards', 'List']) {
      const button = screen.getByRole('button', { name });
      expect(button.textContent).toBe('');
      expect(button.querySelector('svg')?.classList.contains(hardwareStyles.layoutIcon)).toBe(true);
      expect(button.getAttribute('data-tooltip')).toBe(name);
      expect(button.hasAttribute('title')).toBe(false);
    }
  });

  it('preserves the grouped layout control border across CSS injection order', () => {
    const css = readFileSync(new NodeURL('./pages/HardwareMonitor.module.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.layoutToggle :global\(\.MuiToggleButton-root\.MuiToggleButtonGroup-grouped\)\s*\{[^}]*border-color:\s*var\(--border\)/);
  });

  it('shares grip moves between layouts and restores device IDs after remount', async () => {
    const page = <MemoryRouter><HardwareMonitor /></MemoryRouter>;
    const first = render(page);
    const grip = () => screen.findByRole('button', { name: 'Reorder Rebecca' });
    const order = () => screen.getAllByRole('button', { name: /^Reorder / }).map(el => el.getAttribute('aria-label'));
    try {
      fireEvent.keyDown(await grip(), { key: 'End' });
      fireEvent.click(screen.getByRole('button', { name: 'List' }));
      expect(order()[2]).toBe('Reorder Rebecca');
      fireEvent.keyDown(await grip(), { key: 'ArrowUp' });
      first.unmount();
      render(page);
      await grip();
      expect(order()[1]).toBe('Reorder Rebecca');
    } finally {
      localStorage.removeItem('admin.hardware.deviceOrder');
    }
  });

  it('switches exclusively between Cards and List, defaulting to Cards', async () => {
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    expect(await screen.findByRole('article', { name: 'Rebecca device' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Hardware target breakdown' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cards' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    expect(screen.getByRole('table', { name: 'Hardware target breakdown' })).toBeTruthy();
    expect(screen.queryByRole('article', { name: 'Rebecca device' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    expect(screen.getByRole('article', { name: 'Rebecca device' })).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Hardware target breakdown' })).toBeNull();
  });

  it('places RAM and VRAM captions before their bars with percentage and GiB capacity', async () => {
    const device = target('rebecca', 'Rebecca');
    device.summary = summary({
      memory: { usedBytes: 112 * 1024 ** 3, totalBytes: 128 * 1024 ** 3, utilizationPercent: 87.5, architecture: 'host-only', coverage: metricCoverage() },
      acceleratorMemory: { usedBytes: 19 * 1024 ** 3, totalBytes: 24 * 1024 ** 3, utilizationPercent: 79.2, coverage: metricCoverage() },
    });
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    for (const caption of ['87.5% · 112 / 128 GiB', '79.2% · 19 / 24 GiB']) {
      const annotation = within(card).getByText(caption);
      expect(annotation.className).toBe(deviceStyles['device-memory-caption']);
      expect(annotation.nextElementSibling?.classList.contains('hardware-bar')).toBe(true);
    }
  });

  it.each([
    { usedBytes: 750 * 1000 ** 3, totalBytes: 1000 ** 4, capacity: '0.8 / 1 TB' },
    { usedBytes: 375 * 1000 ** 3, totalBytes: 500 * 1000 ** 3, capacity: '375 / 500 GB' },
  ])('adds a percentage-only disk pie with decimal capacity details: $capacity', async ({ usedBytes, totalBytes, capacity }) => {
    const device = target('rebecca', 'Rebecca');
    device.summary = summary({
      storage: { usedBytes, totalBytes, utilizationPercent: 75, coverage: metricCoverage() },
    });
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    const row = card.querySelector(`.${deviceStyles['device-activity']}`) as HTMLElement;
    expect(within(row).getByRole('img', { name: 'Rebecca card disk usage 75%' })).toBeTruthy();
    expect(within(row).getByText('DISK')).toBeTruthy();
    expect(within(row).getByText('75%')).toBeTruthy();
    expect(row.textContent).not.toMatch(/GB|TB/);
    fireEvent.focus(within(row).getByText('DISK').closest(`.${deviceStyles['device-meter']}`) as HTMLElement);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toBe(`Disk usage · ${capacity}`);
    expect(tooltip.className).toMatch(/(?:^|\s)_?tooltip(?:_|\s|$)/);
  });

  it('keeps missing disk utilization unknown instead of displaying zero', async () => {
    const device = target('rebecca', 'Rebecca');
    device.summary = summary({
      storage: { usedBytes: null, totalBytes: null, utilizationPercent: null, coverage: metricCoverage('unsupported') },
    });
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    const gauge = within(card).getByRole('img', { name: 'Rebecca card disk usage: no data' });
    expect(gauge.classList.contains('is-unknown')).toBe(true);
    expect(gauge.closest(`.${deviceStyles['device-meter']}`)?.textContent).toBe('DISK—');
  });

  it('places a cpu/gpu thermometer pair beside the memory meters and keeps unknown temperature unknown', async () => {
    const device = target('rebecca', 'Rebecca');
    device.summary = summary({ memory: { ...device.summary.memory, architecture: 'host-only' },
      sensors: { ...device.summary.sensors,
      cpu: { ...device.summary.sensors.cpu, temperatureC: null, powerDrawWatts: null },
      gpu: { ...device.summary.sensors.gpu, temperatureC: null, powerDrawWatts: null } } });
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [{ ...device, latestAttempt: null }] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    const memory = card.querySelector(`.${deviceStyles['device-memory']}`);
    const thermal = card.querySelector(`.${deviceStyles['device-thermals']}`);
    expect(memory?.parentElement?.className).toBe(deviceStyles['device-memory-thermal']);
    expect(memory?.nextElementSibling).toBe(thermal);
    expect(within(thermal as HTMLElement).getByRole('img', { name: 'Rebecca CPU temperature: no data' }).classList.contains(deviceStyles['tone-unknown'])).toBe(true);
    expect(within(thermal as HTMLElement).getByRole('img', { name: 'Rebecca GPU temperature: no data' }).classList.contains(deviceStyles['tone-unknown'])).toBe(true);
    expect(thermal?.querySelector('[data-thermometer-fill]')).toBeNull();
    expect(card.querySelector('.hardware-temperature')).toBeNull();
  });

  it('shows one SoC meter on a unified-memory host instead of the cpu/gpu pair', async () => {
    const device = target('spark', 'Spark · worker');
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Spark · worker device' });
    const thermal = within(card).getByRole('group', { name: 'Spark · worker thermal meters' });
    expect(within(thermal).getByRole('img', { name: 'Spark · worker SoC temperature 68°C' })).toBeTruthy();
    expect(within(thermal).queryByRole('img', { name: /CPU temperature/ })).toBeNull();
    expect(within(thermal).queryByRole('img', { name: /GPU temperature/ })).toBeNull();
  });

  it('colors the cpu/gpu thermometers from sensor limits without changing raw readings', async () => {
    const device = target('rebecca', 'Rebecca');
    device.summary = summary({ memory: { ...device.summary.memory, architecture: 'host-only' },
      sensors: { ...device.summary.sensors,
      cpu: { ...device.summary.sensors.cpu, temperatureC: 68, warningC: 50, criticalC: 60 } } });
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: [device] });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const card = await screen.findByRole('article', { name: 'Rebecca device' });
    const gauge = within(card).getByRole('img', { name: 'Rebecca CPU temperature 68°C' });
    expect(gauge.classList.contains(deviceStyles['tone-error'])).toBe(true);
    expect(gauge.querySelector('[data-thermometer-fill]')).toBeTruthy();
    // The GPU meter keeps its own unthresholded reading.
    const gpu = within(card).getByRole('img', { name: 'Rebecca GPU temperature 68°C' });
    expect(gpu.classList.contains(deviceStyles['tone-error'])).toBe(false);
    expect(gpu.querySelector('[data-thermometer-fill]')).toBeTruthy();
  });

  it('renders real engine slots on the bound device cards with explicit cluster-wide measurement basis', async () => {
    const shared = { endpointId: 'dual', endpointName: 'Dual TensorFold', targetIds: ['spark', 'spark2'],
      backend: 'tensorfold', backendLabel: 'TensorFold', models: ['deepseek'], contextLength: 1048576, phase: 'prefilling',
      running: 1, queued: 2, capacity: 4, runningBasis: 'scheduler', state: 'fresh', errorCode: null,
      sampledAt: Date.now(), lastAttemptAt: Date.now(), decodePeak: 72, prefillPeak: 1200, decode: { value: 50, basis: 'health-counter-window', measuredAt: Date.now() },
      prefill: { value: 1000, basis: 'engine-prefill-mean', measuredAt: Date.now() - 1000 } };
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: fleetStatus.targets.map((t) => ({ ...t,
      inferenceSlots: t.id === 'rebecca' ? [{ ...shared, endpointId: 'solo', endpointName: 'Rebecca Strata',
        backend: 'strata', backendLabel: 'Strata', models: ['qwen'], targetIds: ['rebecca'], phase: 'decoding', capacity: 1,
        prefill: null, decode: { value: 65, basis: 'sliding-window', measuredAt: Date.now() } }] : [shared],
    })) });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    const rebecca = await screen.findByRole('article', { name: 'Rebecca device' });
    expect(within(rebecca).getByText('Strata')).toBeTruthy();
    expect(within(rebecca).getByText('65')).toBeTruthy();
    const decode = rebecca.querySelector('[aria-label="Decode (tok/s)"]')?.querySelector(`.${deviceStyles['engine-rate']}`) as HTMLElement;
    expect([...rebecca.querySelectorAll('[data-rate-tile]')].map(node => node.getAttribute('aria-label'))).toEqual(['Prefill (tok/s)', 'Decode (tok/s)']);
    expect(decode.textContent).toBe('65 / — / 72');
    for (const [hint, value] of [['Realtime', '65'], ['Last reading', '—'], ['60s peak', '72']]) {
      const part = decode.querySelector(`[data-tooltip="${hint}"]`) as HTMLElement;
      expect(part.textContent).toBe(value);
      fireEvent.mouseOver(part);
      expect((await screen.findByRole('tooltip')).textContent).toBe(hint);
      fireEvent.mouseLeave(part);
    }
    expect(within(rebecca).getByText('1 running · 2 queued · 1 slot')).toBeTruthy();
    expect(within(rebecca).queryByText('TensorFold')).toBeNull();
    for (const label of ['Spark · worker', 'Spark 2 · head']) {
      const card = screen.getByRole('article', { name: `${label} device` });
      expect(within(card).getByText('Shared endpoint · cluster-wide')).toBeTruthy();
      expect(within(card).getByText('1 running · 2 queued · 4 slots')).toBeTruthy();
      expect(within(card).queryByText('Completed-window prefill mean (uncached)')).toBeNull();
      expect(card.querySelector('footer')).toBeNull();
      expect(within(card).getByText('Prefilling')).toBeTruthy();
      expect(card.querySelector('[aria-label="Prefill (tok/s)"] strong')?.textContent).toBe('— / 1000 / 1200');
      expect(card.querySelector('[data-tooltip="60s peak"]')?.textContent).toBe('1200');
      expect([...card.querySelectorAll('[data-tooltip="60s peak"]')][1].textContent).toBe('72');
    }
    const status = within(screen.getByRole('article', { name: 'Spark · worker device' }))
      .getByRole('img', { name: 'Spark · worker status · hardware fresh' });
    fireEvent.mouseOver(status);
    const info = await screen.findByRole('tooltip');
    expect(info.textContent).toContain('Prefill: Last reading · Engine-reported prefill mean');
    expect(info.textContent).toContain('Measured at');
    expect(info.textContent).toContain('Last attempt');
    expect(info.textContent).toContain('Engine metrics · sampled at');
    fireEvent.mouseLeave(status);
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    expect(screen.queryByText('Rebecca hardware details')).toBeNull();
  });

  it('keeps disabled, unavailable and stale slots visible and marks cached rates as expired', async () => {
    mocks.status.mockResolvedValue({ ...fleetStatus, targets: fleetStatus.targets.map((t, index) => ({ ...t,
      inferenceSlots: [{ endpointId: t.id, endpointName: `${t.id} engine`, targetIds: [t.id], backend: 'strata', backendLabel: 'Strata',
        models: ['last-seen'], contextLength: 1048576, phase: 'decoding', running: 4, queued: 8, capacity: 4,
        runningBasis: 'engine', state: ['disabled', 'unavailable', 'stale'][index], errorCode: null,
        sampledAt: 1000, lastAttemptAt: 6000, decode: { value: 999, basis: 'sliding-window', measuredAt: 1000 }, prefill: null }],
    })) });
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    for (const [label, state] of [['Rebecca', 'Disabled'], ['Spark · worker', 'Unavailable'], ['Spark 2 · head', 'Stale']]) {
      const card = await screen.findByRole('article', { name: `${label} device` });
      expect(within(card).getByText(state)).toBeTruthy();
      expect(within(card).getByText('Running unknown · Queue unknown')).toBeTruthy();
      expect(within(card).getByText('999').className).toContain(deviceStyles['engine-rate-expired']);
      expect((card.querySelector('[aria-label="Decode (tok/s)"]')?.querySelector(`.${deviceStyles['engine-rate']}`) as HTMLElement).textContent).toBe('— / 999 / —');
      // A cached window would read as the current one, so it is not shown.
      expect(within(card).queryByText(/Context /)).toBeNull();
    }
    fireEvent.mouseOver(screen.getByRole('img', { name: 'Spark 2 · head status · hardware fresh' }));
    const info = await screen.findByRole('tooltip');
    expect(info.textContent).toContain('Stale');
    expect(info.textContent).toContain('Decode: Last reading');
  });

  it('shows unbound devices without inventing an inference endpoint', async () => {
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    expect(await screen.findAllByText('No inference endpoint bound')).toHaveLength(3);
  });

  it('separates Realtime and History, and the shared selectors show all three physical targets', async () => {
    render(<MemoryRouter initialEntries={['/hardware?view=realtime&scope=fleet&series=summary-and-targets&range=24h']}><HardwareMonitor /><CurrentPath /></MemoryRouter>);

    expect(screen.getByRole('tab', { name: 'Realtime' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole('tab', { name: 'History' })).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe('/hardware'));
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe('/hardware/history'));
    fireEvent.click(screen.getByRole('tab', { name: 'Realtime' }));
    await waitFor(() => expect(screen.getByTestId('route-path').textContent).toBe('/hardware'));
    expect(screen.queryByLabelText('Scope')).toBeNull();
    expect(screen.queryByLabelText('Series')).toBeNull();
    expect(screen.queryByLabelText('Range')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    const table = await screen.findByRole('table', { name: 'Hardware target breakdown' });
    expect(within(table).getByText('Rebecca')).toBeTruthy();
    expect(within(table).getByText('Spark · worker')).toBeTruthy();
    expect(within(table).getByText('Spark 2 · head')).toBeTruthy();
    expect(screen.queryByText('Power')).toBeNull();
    expect(screen.queryByRole('img', { name: 'Average GPU utilization 45%' })).toBeNull();
    expect(within(table).getByRole('columnheader', { name: 'Uptime / reboot' })).toBeTruthy();
    expect(within(table).getAllByText('1h 0m')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    expect(screen.queryByText('Rebecca hardware details')).toBeNull();
    expect(screen.queryByText(/targets reporting/)).toBeNull();
  });

  it('omits the Realtime summary strip for every legacy series value without hiding devices', async () => {
    for (const series of ['summary', 'targets', 'summary-and-targets']) {
      cleanup();
      const { container } = render(<MemoryRouter initialEntries={[`/hardware?view=realtime&scope=fleet&series=${series}`]}><HardwareMonitor /></MemoryRouter>);
      expect(await screen.findByRole('article', { name: 'Rebecca device' })).toBeTruthy();
      expect(container.querySelector('.hardware-metric-grid')).toBeNull();
      expect(screen.queryByRole('img', { name: 'CPU utilization 50%' })).toBeNull();
      expect(screen.queryByText('Power')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'List' }));
      expect(screen.getByRole('table', { name: 'Hardware target breakdown' })).toBeTruthy();
      expect(container.querySelector('.hardware-metric-grid')).toBeNull();
    }
  });

  it('uses the global scope, series, and Last 7 days selectors for one History response powering every chart', async () => {
    render(<MemoryRouter initialEntries={['/hardware?view=history&scope=group:spark-cluster&series=summary-and-targets&range=7d']}><HardwareMonitor /></MemoryRouter>);

    expect((await screen.findByLabelText('Range') as HTMLSelectElement).value).toBe('7d');
    await waitFor(() => expect(mocks.metrics).toHaveBeenCalled());
    const input = mocks.metrics.mock.calls.at(-1)?.[0] as { scope: string; series: string; from: number; to: number };
    expect(input.scope).toBe('group:spark-cluster');
    expect(input.series).toBe('summary-and-targets');
    expect(input.to - input.from).toBe(7 * 24 * 60 * 60 * 1_000);
    expect(screen.getByRole('img', { name: 'Power history' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'GPU utilization history' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'Target availability and reboot history' })).toBeTruthy();
    expect(screen.getByText('Estimated board energy')).toBeTruthy();
    expect(screen.getByText('Spark · worker')).toBeTruthy();
    expect(screen.getAllByText('Spark 2 · head').length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText(/Weighted average · Spark cluster summary ·/).length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText(/coverage 3 of 3 targets/).length).toBeGreaterThan(0);
  });

  it('renders dedicated accelerator memory history only when applicable', async () => {
    mocks.metrics.mockImplementation(async (
      { scope, series }: { scope: string; series: 'summary-and-targets' | 'summary' | 'targets' },
    ) => historyResponse(scope, series, 50));
    const { unmount } = render(
      <MemoryRouter initialEntries={['/hardware?view=history&scope=fleet&series=summary-and-targets&range=24h']}>
        <HardwareMonitor />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('img', { name: 'Dedicated accelerator memory history' })).toBeTruthy();
    unmount();

    mocks.metrics.mockImplementation(async (
      { scope, series }: { scope: string; series: 'summary-and-targets' | 'summary' | 'targets' },
    ) => historyResponse(scope, series));
    render(
      <MemoryRouter initialEntries={['/hardware?view=history&scope=fleet&series=summary-and-targets&range=24h']}>
        <HardwareMonitor />
      </MemoryRouter>,
    );
    await screen.findByRole('img', { name: 'System and unified memory history' });
    expect(screen.queryByRole('img', { name: 'Dedicated accelerator memory history' })).toBeNull();
  });

  it('shows and moves History point tooltips immediately like LLM Usage', async () => {
    mocks.metrics.mockImplementation(async () => historyResponse('fleet', 'summary-and-targets', 50));
    render(
      <MemoryRouter initialEntries={['/hardware?view=history&scope=fleet&series=summary-and-targets']}>
        <HardwareMonitor />
      </MemoryRouter>,
    );
    await screen.findByRole('img', { name: 'Dedicated accelerator memory history' });
    const charts = screen.getAllByRole('img').filter((chart) => chart.querySelector('.hardware-chart-hit-point'));
    expect(charts).toHaveLength(9);
    for (const chart of charts) {
      const points = chart.querySelectorAll('.hardware-chart-hit-point');
      expect(points).toHaveLength(6);
      expect(points[0].querySelector('title')).toBeNull();
      fireEvent.mouseEnter(points[0], { clientX: 100, clientY: 120 });
      const tooltip = screen.getByRole('tooltip');
      expect(tooltip.textContent).toContain('All hardware summary');
      expect(tooltip.textContent).toContain('coverage 3 of 3 targets');
      expect(tooltip.style.left).toBe('114px');
      fireEvent.mouseMove(points[0], { clientX: 160, clientY: 180 });
      expect(screen.getByRole('tooltip').style.left).toBe('174px');
      expect(screen.getByRole('tooltip').style.top).toBe('194px');
      fireEvent.mouseLeave(points[0]);
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.mouseEnter(points[2], { clientX: 100, clientY: 120 });
      expect(screen.getByRole('tooltip').textContent).toContain('Target series');
      expect(screen.getByRole('tooltip').textContent).toContain('Spark · worker');
      expect(screen.getByRole('tooltip').textContent).toContain('coverage 1 of 1 samples');
      fireEvent.mouseLeave(points[2]);
    }
    const marker = screen.getByLabelText(/Reboot marker · Spark 2 · head ·/);
    expect(marker.querySelector('title')).toBeNull();
    fireEvent.mouseEnter(marker, { clientX: 120, clientY: 140 });
    expect(screen.getByRole('tooltip').textContent).toContain('Reboot marker · Spark 2 · head');
    expect(screen.getByRole('tooltip').textContent).toContain('cause unknown');
    fireEvent.mouseLeave(marker);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('hides selected-scope History summary cards in Targets only mode', async () => {
    render(
      <MemoryRouter initialEntries={['/hardware?view=history&scope=fleet&series=targets&range=24h']}>
        <HardwareMonitor />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('img', { name: 'Power history' })).toBeTruthy();
    expect(screen.queryByText('Estimated board energy')).toBeNull();
    expect(screen.getAllByLabelText(/Target series · Spark · worker ·/).length).toBeGreaterThan(0);
  });

  it('pages running endpoints by ID across refresh and hides stopped LLMs', async () => {
    vi.useFakeTimers();
    const slots = ['first', 'qwen4', 'offline'].map((model, i) => ({
      endpointId: `engine:abc${i ? `:${model}` : ''}`, endpointName: 'Rebecca', models: [model],
      targetIds: ['rebecca'], backend: 'basalt', state: 'unavailable', running: null, queued: null,
    }));
    const rows = slots.map(({ models: [id] }) => ({ id, isLlm: true, memoryBudget: {}, state: id === 'offline' ? 'stopped' : 'running' }));
    const refresh = () => {
      mocks.status.mockResolvedValue({ ...fleetStatus, targets: fleetStatus.targets.map(t => ({ ...t, inferenceSlots: t.id === 'rebecca' ? [...slots] : [] })) });
      mocks.control.mockResolvedValue({ enabled: true, targets: [{ targetId: 'rebecca', enabled: true, panel: { pools: [], rows } }] });
    };
    refresh();
    render(<MemoryRouter><HardwareMonitor /></MemoryRouter>);
    await act(async () => {});
    const card = within(screen.getByRole('article', { name: 'Rebecca device' }));
    fireEvent.click(card.getByRole('button', { name: 'Next model' }));
    expect(card.getByText('qwen4')).toBeTruthy();
    expect(card.getByRole('button', { name: 'Next model' }).hasAttribute('disabled')).toBe(true);
    slots.reverse(); refresh();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(card.getByText('qwen4')).toBeTruthy();
    rows[1].state = 'stopped'; refresh();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(card.getByText('first')).toBeTruthy();
    expect(card.queryByRole('button', { name: 'Next model' })).toBeNull();
  });

  it('refreshes control state on the same cycle as telemetry, and never in History', async () => {
    vi.useFakeTimers();
    render(<MemoryRouter initialEntries={['/hardware?view=realtime']}><HardwareMonitor /></MemoryRouter>);
    // Let topology load before measuring the shared polling cadence.
    await act(async () => {});
    expect(mocks.status).toHaveBeenCalled();
    const before = { control: mocks.control.mock.calls.length, status: mocks.status.mock.calls.length };
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(mocks.control.mock.calls.length - before.control).toBe(3);
    expect(mocks.status.mock.calls.length - before.status).toBe(3);
    cleanup();

    const beforeHistory = mocks.control.mock.calls.length;
    render(<MemoryRouter initialEntries={['/hardware/history']}><HardwareMonitor /></MemoryRouter>);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(mocks.control.mock.calls.length).toBe(beforeHistory);
  });

  it('pauses Realtime polling while hidden and keeps the last safe response on a transient error', async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const liveStatus = { ...fleetStatus, targets: fleetStatus.targets.map((t) => ({ ...t,
      inferenceSlots: [{ endpointId: t.id, endpointName: t.label, targetIds: [t.id], backend: 'strata', backendLabel: 'Strata',
        models: ['qwen'], contextLength: null, phase: 'decoding', running: 1, queued: 2, capacity: 1,
        runningBasis: 'engine', state: 'fresh', errorCode: null, sampledAt: Date.now(), lastAttemptAt: Date.now(),
        decode: { value: 65, basis: 'sliding-window', measuredAt: Date.now() }, prefill: null }],
    })) };
    mocks.status.mockResolvedValueOnce(liveStatus).mockRejectedValueOnce(new Error('temporary network error'));
    render(<MemoryRouter initialEntries={['/hardware?view=realtime']}><HardwareMonitor /></MemoryRouter>);
    await vi.waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(screen.getAllByText('65')).toHaveLength(3));

    visibility = 'hidden';
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.status).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('Spark 2 · head').length).toBeGreaterThan(0);

    visibility = 'visible';
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(screen.getByText(/Showing last safe response/i)).toBeTruthy());
    expect(screen.getAllByText('Spark 2 · head').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Stale')).toHaveLength(3);
    expect(screen.getAllByText('Running unknown · Queue unknown')).toHaveLength(3);
    expect(screen.getAllByText('65')).toHaveLength(3);
    expect([...document.querySelectorAll('[aria-label="Decode (tok/s)"]')].map(node => node.textContent)).toEqual(Array(3).fill('Decode (tok/s)— / 65 / —'));
  });

  it('ignores a slower superseded status request after the scope changes', async () => {
    let resolveFleet: ((value: typeof fleetStatus) => void) | undefined;
    const slowFleet = new Promise<typeof fleetStatus>((resolve) => { resolveFleet = resolve; });
    const sparkStatus = {
      ...fleetStatus,
      scope: { id: 'group:spark-cluster', label: 'Spark cluster', kind: 'group' },
      coverage: { reportingTargets: 2, selectedTargets: 2, state: 'complete' },
      targets: [target('spark', 'Spark · worker'), target('spark2', 'Spark 2 · head')],
    };
    mocks.status.mockImplementation((scope: string) => scope === 'fleet' ? slowFleet : Promise.resolve(sparkStatus));
    render(
      <MemoryRouter initialEntries={['/hardware?view=realtime&scope=fleet']}>
        <HardwareMonitor />
        <Link to="/hardware?view=realtime&scope=group:spark-cluster">switch scope</Link>
      </MemoryRouter>,
    );
    // Wait until the fleet topology has loaded and the initial fleet status
    // request is in flight, so the scope change validates against real topology.
    await vi.waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(1));
    fireEvent.click(await screen.findByRole('link', { name: 'switch scope' }));
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    const table = await screen.findByRole('table', { name: 'Hardware target breakdown' });
    expect(within(table).getByText('Spark · worker')).toBeTruthy();
    expect(within(table).getByText('Spark 2 · head')).toBeTruthy();
    expect(within(table).queryByText('Rebecca')).toBeNull();
    resolveFleet?.(fleetStatus);
    await Promise.resolve();
    expect(within(table).queryByText('Rebecca')).toBeNull();
    await vi.waitFor(() => expect(mocks.status).toHaveBeenLastCalledWith('group:spark-cluster', expect.anything()));
  });
});


describe('Hardware Monitor realtime visuals', () => {
  it('retains physical memory pools, gauges and temperatures in the device list', async () => {
    render(<MemoryRouter initialEntries={['/hardware?view=realtime&scope=fleet&series=summary-and-targets&range=24h']}><HardwareMonitor /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    const table = await screen.findByRole('table', { name: 'Hardware target breakdown' });
    expect(within(table).getAllByText('Uni')).toHaveLength(2);
    expect(within(table).getAllByText('Sys')).toHaveLength(1);
    expect(within(table).getAllByText('GPU')).toHaveLength(1);
    expect(within(table).getByRole('img', { name: 'Rebecca CPU utilization 50%' })).toBeTruthy();
    expect(within(table).getByRole('img', { name: 'Spark · worker temperature gauge' })).toBeTruthy();
    const rows = within(table).getAllByRole('row');
    expect(within(table).getByRole('columnheader', { name: 'GPU usage (%/W)' })).toBeTruthy();
    expect(within(table).queryByRole('columnheader', { name: 'State' })).toBeNull();
    expect(within(rows[1]).getByText('45%')).toBeTruthy();
    expect(within(rows[1]).getByText('120W')).toBeTruthy();
    expect(within(table).getAllByRole('img', { name: /^State fresh/ })).toHaveLength(3);
    expect(screen.queryByText(/68 °C/)).toBeNull();
    expect(screen.getAllByText('68°C')).toHaveLength(3);
    expect(screen.queryByText('Physical telemetry and independently collected engine metrics.')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Devices' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    expect(screen.queryByText('Rebecca hardware details')).toBeNull();
  });


});

const endpointTopology: HardwareTopologyResponse = {
  ...topology,
  endpoints: [
    { id: 'vllm-gb10', name: 'Spark vLLM', enabled: true, targetIds: ['spark', 'spark2'] },
    { id: 'vllm-off', name: 'Offline vLLM', enabled: false, targetIds: ['rebecca'] },
    { id: 'vllm-loose', name: 'No-target vLLM', enabled: true, targetIds: [] },
  ],
};

const endpointStatus = {
  ...fleetStatus,
  scope: { id: 'endpoint:vllm-gb10', label: 'Spark vLLM', kind: 'endpoint' },
  coverage: { reportingTargets: 2, selectedTargets: 2, state: 'complete' },
  targets: [target('spark', 'Spark · worker'), target('spark2', 'Spark 2 · head')],
};

function renderWithEndpointTopology(entry: string) {
  mocks.topology.mockResolvedValue(endpointTopology);
  mocks.status.mockImplementation(
    (scope: string) => (scope === 'endpoint:vllm-gb10' ? Promise.resolve(endpointStatus) : Promise.resolve(fleetStatus)),
  );
  return render(<MemoryRouter initialEntries={[entry]}><HardwareMonitor /></MemoryRouter>);
}

describe('Hardware Monitor endpoint scopes', () => {
  it('pins every card and chart to the endpoint scope encoded in the URL', async () => {
    renderWithEndpointTopology('/hardware?view=realtime&scope=endpoint:vllm-gb10&series=summary-and-targets&range=24h');
    fireEvent.click(await screen.findByRole('button', { name: 'List' }));
    const table = await screen.findByRole('table', { name: 'Hardware target breakdown' });
    expect(within(table).getByText('Spark · worker')).toBeTruthy();
    expect(within(table).getByText('Spark 2 · head')).toBeTruthy();
    expect(within(table).queryByText('Rebecca')).toBeNull();
    expect(within(table).queryByRole('columnheader', { name: 'State' })).toBeNull();
    await vi.waitFor(() => expect(mocks.status).toHaveBeenLastCalledWith('endpoint:vllm-gb10', expect.anything()));

    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    await screen.findByRole('img', { name: 'Power history' });
    await vi.waitFor(() => {
      const input = mocks.metrics.mock.calls.at(-1)?.[0] as { scope: string; from: number; to: number };
      expect(input.scope).toBe('endpoint:vllm-gb10');
    });
  });

  it('canonicalizes the scope when the URL names a missing or disabled endpoint', async () => {
    for (const badScope of ['endpoint:vllm-off', 'endpoint:ghost']) {
      cleanup();
      renderWithEndpointTopology(`/hardware?view=realtime&scope=${badScope}&series=summary-and-targets&range=24h`);
      fireEvent.click(await screen.findByRole('button', { name: 'List' }));
      const table = await screen.findByRole('table', { name: 'Hardware target breakdown' });
      expect(within(table).getByText('Rebecca')).toBeTruthy();
      await vi.waitFor(() => expect(mocks.status).toHaveBeenLastCalledWith('fleet', expect.anything()));
    }
  });

});
