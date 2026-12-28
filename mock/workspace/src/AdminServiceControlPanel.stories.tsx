import { useState } from 'react';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { ServiceControls, type ManualPanel } from '../../../web/admin/src/components/ServiceControlPanel';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { MockAdminEngineDevice } from './adminEngineDeviceFixture';
import { previewTarget, probes } from './engineIdentityFixture';

import { captureInRunner } from './acceptance';

export default { title: 'Admin/Service Control Panel' };

const dedicated: ManualPanel = {
  pools: [{ kind: 'ramMiB', total: 131072, free: 69632, headroom: 8192, pending: 0 },
    { kind: 'vramMiB', total: 98304, free: 38912, headroom: 2048, pending: 0 }],
  rows: [
    { id: 'primary', name: 'Qwen3.8 Flash Next', backend: 'Basalt', isLlm: true, state: 'running', memoryBudget: { vramMiB: 49152 } },
    { id: 'tts', name: 'Breeze TTS', backend: '', isLlm: false, state: 'running', memoryBudget: { vramMiB: 9216 } },
    { id: 'image', name: 'ComfyUI', backend: '', isLlm: false, state: 'running', memoryBudget: { vramMiB: 16384 } },
    { id: 'qwen4', name: 'Qwen4 35B-A3B', backend: '', isLlm: true, state: 'stopped', memoryBudget: { ramMiB: 24576, vramMiB: 13312 } },
    { id: 'large', name: 'Mistral 5 Nano', backend: '', isLlm: true, state: 'stopped', memoryBudget: { vramMiB: 61440 } },
    { id: 'worker', name: 'Immich Worker', backend: '', isLlm: false, state: 'running', memoryBudget: {} },
  ],
};
const shared: ManualPanel = {
  pools: [{ kind: 'unifiedMiB', total: 131072, free: 69632, headroom: 8192, pending: 0 }],
  rows: [
    { id: 'glm', name: 'GLM 5.3 Flash', backend: 'TensorFold', isLlm: true, state: 'running', memoryBudget: { unifiedMiB: 61440 } },
    { id: 'qwen4', name: 'Qwen4 35B-A3B', backend: '', isLlm: true, state: 'stopped', memoryBudget: { unifiedMiB: 49152 } },
  ],
};

const warming: ManualPanel = { ...dedicated, rows: [
  { ...dedicated.rows[0], backend: '', error: 'model_not_ready' },
  { ...dedicated.rows[3], error: 'command_failed' },
] };

function Preview({ initial = dedicated, open = false }: { initial?: ManualPanel; open?: boolean }) {
  const unified = initial === shared;
  const [panel, setPanel] = useState(initial);
  const target = previewTarget(unified ? probes.tensorfold : probes.basalt, unified, Date.now());
  const change = (id: string, state: ManualPanel['rows'][number]['state']) => setPanel(prev => ({ ...prev,
    rows: prev.rows.map(row => row.id === id ? { ...row, state } : row),
  }));
  return <main className={hardwareStyles.root}>
    <div style={{ padding: 24, maxWidth: 560 }}>
      <InferenceDeviceCard target={target} headStatus={<ServiceControls panel={panel} initiallyOpen={open} onToggle={async (id, action) => {
        change(id, action === 'start' ? 'starting' : 'stopping');
        await new Promise(resolve => setTimeout(resolve, 1200));
        change(id, action === 'start' ? 'running' : 'stopped');
      }} />} />
    </div>
    <TooltipLayer />
  </main>;
}

export const DeviceCardWithGear = { tags: ['!test'], render: () => <Preview /> };
export const OpenPanel = {
  tags: ['test'], render: () => <Preview open />,
  play: () => captureInRunner('[role="dialog"]', 'dedicated-budget'),
};
export const ModelLoading = {
  tags: ['test'], render: () => <Preview initial={warming} open />,
  play: () => captureInRunner('[role="dialog"]', 'model-loading'),
};
export const UnifiedMemory = {
  tags: ['test'], render: () => <Preview initial={shared} open />,
  play: () => captureInRunner('[role="dialog"]', 'unified-budget'),
};
export const HardwarePage = { tags: ['!test'], render: () => <MockAdminEngineDevice manual={dedicated} /> };

export const MixedDeviceHeaders = {
  tags: ['test'],
  render: () => {
    const target = previewTarget(probes.basalt, false, Date.now());
    return <main className={hardwareStyles.root}>
      <div data-device-headers style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 360px)', gap: 12, padding: 16, width: 'max-content' }}>
        <InferenceDeviceCard target={target} headStatus={<ServiceControls panel={dedicated} onToggle={async () => {}} />} />
        <InferenceDeviceCard target={{ ...target, id: 'secondary', label: 'Secondary' }} />
      </div>
    </main>;
  },
  play: () => captureInRunner('[data-device-headers]', 'with-and-without-settings'),
};
