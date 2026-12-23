import { useEffect, useState, type ReactNode } from 'react';
import { userEvent, waitFor, within } from 'storybook/test';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { ServiceControlPanel, ServiceSettingsButton } from '../../../web/admin/src/components/ServiceControlPanel';
import type { ServiceControlRow } from '../../../web/admin/src/components/ServiceControlPanel';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { deviceTarget } from './adminEngineDeviceFixture';

export default { title: 'Admin/Service Control Panel' };

/* Mocks the proposed rebecca card: the shipped InferenceDeviceCard untouched,
   with the header mode switch replaced by a ⚙ that opens the service sheet. */

/* Fixture mirrors rebecca's real ledger on 2026-12-22: one 96 GB card,
   basalt (Qwen3.8-FN) holding ~73 GiB, breeze-tts 8.7, comfyui 0.5. */
const REBECCA_ROWS: ServiceControlRow[] = [
  { id: 'basalt-qwen38fn', label: 'basalt · Qwen3.8-Flash-Next', backend: 'basalt', state: 'running', gpuMiB: 73_044 },
  { id: 'breeze-tts', label: 'breeze-tts', backend: 'vllm', state: 'running', gpuMiB: 8_896 },
  { id: 'comfyui', label: 'comfyui', backend: 'pytorch', state: 'running', gpuMiB: 550 },
  { id: 'qwen4-35b-a3b', label: 'qwen4 · 35B-A3B NVFP4', backend: 'basalt', state: 'stopped', gpuMiB: 13_312 },
  { id: 'mistral5-nano', label: 'mistral5-nano · MXFP4', backend: 'basalt', state: 'stopped', gpuMiB: 59_000 },
  { id: 'cavaminer', label: 'cavaminer', backend: 'miner', state: 'running', gpuMiB: 0 },
];

export function ServiceDeviceCard({ rows = REBECCA_ROWS, noSlots = false, initial = 'closed' }: {
  rows?: ServiceControlRow[]; noSlots?: boolean; initial?: 'closed' | 'open';
}) {
  const [open, setOpen] = useState(initial === 'open');
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [live, setLive] = useState(rows);
  useEffect(() => { if (anchor) setOpen(true); }, [anchor]);
  /* Fire-and-forget: the row shows starting/stopping until the agent's next
     status sample flips it — the mock delays that by 1.2 s. */
  const toggle = async (id: string, next: boolean) => {
    setLive(prev => prev.map(row => row.id === id ? { ...row, state: next ? 'starting' : 'stopping' } : row));
    await new Promise(resolve => setTimeout(resolve, 1_200));
    setLive(prev => prev.map(row => row.id === id ? { ...row, state: next ? 'running' : 'stopped' } : row));
  };
  const base = deviceTarget();
  const target = {
    ...base,
    inferenceSlots: noSlots ? [] : base.inferenceSlots,
  };
  return <div style={{ position: 'relative' }}>
    <InferenceDeviceCard target={target} responseAvailable headStatus={<ServiceSettingsButton onClick={setAnchor} />} />
    {open && <div style={{ position: 'absolute', top: 44, right: 12, zIndex: 5 }}>
      <ServiceControlPanel rows={live} gpuTotalMiB={97_887} onClose={() => setOpen(false)} onToggle={toggle} />
    </div>}
  </div>;
}

function Shell({ children }: { children: ReactNode }) {
  return <main className={hardwareStyles.root}>
    <div style={{ padding: 24, maxWidth: 560 }}>{children}</div>
    <TooltipLayer />
  </main>;
}

/** rebecca's card with the ⚙ where the mode switch used to be. */
export const DeviceCardWithGear = { render: () => <Shell><ServiceDeviceCard /></Shell> };

/** The opened sheet over the card: budget header, per-service switches. */
export const OpenPanel = {
  render: () => <Shell><ServiceDeviceCard initial="open" /></Shell>,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const canvas = within(canvasElement);
    // Budget-short service cannot be switched on (mistral5 needs 57.6 GiB).
    const nano = canvas.getByRole('switch', { name: /mistral5/ });
    if (!nano.hasAttribute('disabled')) throw new Error('Budget-short service must not be startable');
    // A start the budget affords goes straight through with a pending state.
    await userEvent.click(canvas.getByRole('switch', { name: /qwen4/ }));
    await waitFor(() => {
      if (!canvas.getByRole('progressbar', { name: /qwen4/ })) throw new Error('No pending spinner');
    });
    await waitFor(() => {
      const done = canvas.getByRole('switch', { name: /qwen4/ }) as HTMLInputElement;
      if (!done.checked) throw new Error('Start never landed');
    }, { timeout: 4_000 });
  },
};

/** spark2: no inference endpoints and no GPU rows in the sheet. */
const SPARK_ROWS: ServiceControlRow[] = [
  { id: 'gateway', label: 'hub gateway', backend: 'node', state: 'running', gpuMiB: null },
  { id: 'miner', label: 'spark-miner', backend: 'miner', state: 'running', gpuMiB: null },
];
export const SparkCardNoGpu = {
  render: () => <Shell><ServiceDeviceCard rows={SPARK_ROWS} noSlots /></Shell>,
};
