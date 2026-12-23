import { useLayoutEffect, useState } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { PageLoadingProvider } from '../../../web/shared/src/PageLoadingContext';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { Layout } from '../../../web/admin/src/Layout';
import { HardwareMonitor } from '../../../web/admin/src/pages/HardwareMonitor';
import { UnsavedChangesProvider } from '../../../web/admin/src/unsavedChanges';
import type { EngineEnrollmentsSnapshot, HardwareControlStatus, HardwareCurrentTarget, HardwareStatusResponse, HardwareTopologyResponse } from '../../../web/admin/src/api';

export const completeMockEnrollment = () => window.dispatchEvent(new Event('storybook:engine-enrolled'));

export function deviceControl(mode: string): HardwareControlStatus {
  return { targetId: 'rebecca', label: 'Rebecca', enabled: true, observedMode: mode, ready: true,
    modes: [{ id: 'basalt-comfyui', label: 'Hybrid', compactLabel: 'Hybrid' },
      { id: 'basalt', label: 'Basalt', compactLabel: 'Basalt' },
      { id: 'tensorfold', label: 'TensorFold', compactLabel: 'TensorFold' },
      { id: 'strata', label: 'Strata', compactLabel: 'Strata' }],
    services: { strata: 'ready', comfyui: 'inactive' }, operation: null, errorCode: null };
}

export function deviceTarget(now = Date.now()): HardwareCurrentTarget {
  const coverage = { reported: 1, temporarilyFailed: 0, unsupported: 0, notApplicable: 0, total: 1, state: 'complete' as const };
  return {
    id: 'rebecca', label: 'Rebecca', groupId: 'rebecca', filesystems: ['/'],
    availability: 'fresh', collectedAt: now, sourceSampledAt: now, collectionState: 'ok', safeErrorCode: null,
    latestAttempt: { collectedAt: now, state: 'ok', errorCode: null }, rebootedAt: null, snapshot: null,
    summary: {
      availability: { freshTargets: 1, selectedTargets: 1 },
      load: { load1: 3, load5: 4, load15: 5, logicalCores: 20, normalized1: 0.15, coverage },
      cpu: { utilizationPercent: 36, coverage },
      memory: { usedBytes: 60 * 1024 ** 3, totalBytes: 128 * 1024 ** 3, utilizationPercent: 46.9,
        architecture: 'host-only', hostOnly: null, unified: null, coverage },
      storage: { usedBytes: 720 * 1000 ** 3, totalBytes: 1000 * 1000 ** 3, utilizationPercent: 72, coverage },
      acceleratorMemory: { usedBytes: 58 * 1024 ** 3, totalBytes: 96 * 1024 ** 3, utilizationPercent: 60.4, coverage },
      power: { drawWatts: 280, limitWatts: 500, coverage },
      gpu: { utilizationPercent: 72, deviceCount: 1, coverage },
      temperature: { temperatureC: 68, source: null, warningC: 80, criticalC: 90, coverage },
      sensors: {
        cpu: { temperatureC: 61, warningC: 80, criticalC: 90, powerDrawWatts: 85, temperatureCoverage: coverage, powerCoverage: coverage },
        gpu: { temperatureC: 68, powerDrawWatts: 195, temperatureCoverage: coverage, powerCoverage: coverage },
      },
    },
    inferenceSlots: [{
      endpointId: 'rebecca-engine', endpointName: 'Rebecca', targetIds: ['rebecca'], backend: 'tensorfold', backendLabel: 'TensorFold',
      models: ['qwen3.8-flash-next'], contextLength: 262144, state: 'fresh', errorCode: null,
      sampledAt: now, lastAttemptAt: now, phase: 'decoding', running: 1, runningBasis: 'scheduler', queued: 0, capacity: 2,
      prefill: { value: 1024, basis: 'completed-window-uncached', measuredAt: now - 5_000 }, prefillPeak: 1280,
      decode: { value: 65.2, basis: 'sliding-window', measuredAt: now }, decodePeak: 72.8,
    }],
  };
}

const topology: HardwareTopologyResponse = {
  enabled: true, endpoints: [],
  groups: [{ id: 'rebecca', label: 'Rebecca', kind: 'standalone' }],
  targets: [{ id: 'rebecca', label: 'Rebecca', groupId: 'rebecca', role: 'Standalone host', filesystems: ['/'] }],
};

function mockAdmin(authenticated: boolean, manual?: HardwareControlStatus['panel']) {
  const panel = manual && structuredClone(manual);
  const originalFetch = window.fetch;
  const OriginalEvents = window.EventSource;
  const enrollments: EngineEnrollmentsSnapshot = { enabled: true, enrollments: [] };
  const senders = new Set<() => void>();
  const publish = () => senders.forEach(send => send());
  const receivedEnrollment = () => {
    const pending = enrollments.enrollments[0];
    if (!pending) return;
    enrollments.enrollments = [{ ...pending, deviceName: 'Lab Spark', profile: 'spark', usedAt: pending.createdAt }];
    publish();
  };
  class EnrollmentEvents {
    onmessage?: (event: MessageEvent<string>) => void;
    private send = () => this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(enrollments) }));
    constructor() { senders.add(this.send); }
    close() { senders.delete(this.send); }
  }
  window.EventSource = EnrollmentEvents as unknown as typeof EventSource;
  window.addEventListener('storybook:engine-enrolled', receivedEnrollment);
  window.fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : input, window.location.href).pathname;
    if (path === '/health') return Response.json({ accessMode: authenticated ? 'authenticated' : 'trusted-lan' });
    if (path === '/admin/api/csrf') return Response.json({ csrfToken: 'story-csrf' });
    if (path === '/admin/api/hardware/topology') return Response.json(topology);
    if (path === '/admin/api/hardware/control') return Response.json({ enabled: true, targets: [{ ...deviceControl('strata'), panel }] });
    if (panel && path === '/admin/api/hardware/control/rebecca' && init?.method === 'POST') {
      const { service } = JSON.parse(String(init.body));
      const row = panel.rows.find(r => r.id === service.id)!;
      row.state = service.action === 'start' ? 'starting' : 'stopping';
      setTimeout(() => { row.state = service.action === 'start' ? 'running' : 'stopped'; }, 1200);
      return Response.json({ operation: { state: 'pending' } }, { status: 202 });
    }
    if (path === '/admin/api/hardware/status') {
      const target = deviceTarget();
      return Response.json({ enabled: true, generatedAt: target.collectedAt!, scope: { id: 'fleet', label: 'All hardware', kind: 'fleet' },
        coverage: { reportingTargets: 1, selectedTargets: 1, state: 'complete' }, summary: target.summary, targets: [target],
      } satisfies HardwareStatusResponse);
    }
    if (path === '/admin/api/engine/enrollments') {
      if (init?.method !== 'POST') return Response.json(enrollments);
      const id = 'story-enrollment';
      // Fixed length and no hyphens inside the random part, so its wrapping is stable before masking.
      const token = Array.from(crypto.getRandomValues(new Uint8Array(22)), byte => byte.toString(16).padStart(2, '0')).join('').slice(0, 43);
      enrollments.enrollments = [{ id, nameHint: '', deviceName: null, profile: null,
        createdAt: Date.UTC(2025, 11, 1, 12), expiresAt: Date.now() + 86_400_000, usedAt: null }];
      publish();
      const installer = `https://hub.example.test/engine/enroll.sh?token=${token}`;
      return Response.json({ id, command: `curl -fsSL '${installer}' | bash`,
        windowsCommand: `powershell.exe -NoProfile -Command "& ([scriptblock]::Create((Invoke-RestMethod '${installer}&shell=powershell')))"` });
    }
    if (path === '/admin/api/engine/enrollments/story-enrollment' && init?.method === 'DELETE') {
      enrollments.enrollments = [];
      publish();
      return Response.json({ ok: true });
    }
    return originalFetch.call(window, input, init);
  };
  return () => {
    window.fetch = originalFetch;
    window.EventSource = OriginalEvents;
    window.removeEventListener('storybook:engine-enrolled', receivedEnrollment);
  };
}

export function MockAdminEngineDevice({ authenticated = false, manual }: { authenticated?: boolean; manual?: HardwareControlStatus['panel'] }) {
  const [ready, setReady] = useState(false);
  const [router] = useState(() => createMemoryRouter([{
    element: <PageLoadingProvider><UnsavedChangesProvider><Layout /><TooltipLayer /></UnsavedChangesProvider></PageLoadingProvider>,
    children: [{ path: '/hardware', element: <HardwareMonitor /> }],
  }], { basename: '/admin', initialEntries: ['/admin/hardware?scope=fleet&series=summary-and-targets&range=24h'] }));
  useLayoutEffect(() => {
    const cleanup = mockAdmin(authenticated, manual);
    setReady(true);
    return cleanup;
  }, [authenticated, manual]);
  return ready && <RouterProvider router={router} />;
}
