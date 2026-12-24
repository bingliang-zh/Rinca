import { useState } from 'react';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { ServiceControls, type ManualPanel } from '../../../web/admin/src/components/ServiceControlPanel';
import hardware from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { deviceTarget } from './adminEngineDeviceFixture';
import { captureInRunner } from './acceptance';

export default { title: 'Admin/Engine Pager' };

function Preview({ single = false }) {
  const [enabled, setEnabled] = useState(single ? ['basalt'] : ['basalt', 'basalt-qwen4']);
  const target = deviceTarget();
  const sample = { ...target.inferenceSlots[0], endpointId: 'engine:rebecca', backend: 'basalt', backendLabel: 'Basalt' };
  target.inferenceSlots = [sample, { ...sample, endpointId: 'engine:rebecca:basalt-qwen4',
    endpointName: 'Rebecca · Qwen4', models: ['Qwen4-35B-A3B'], contextLength: 131072, phase: 'idle', running: 0,
    prefill: { ...sample.prefill!, value: 31200 }, prefillPeak: 32715,
    decode: { ...sample.decode!, value: 385 }, decodePeak: 1080,
  }];
  const panel: ManualPanel = {
    pools: [{ kind: 'ramMiB', total: 131072, free: 69632, headroom: 0, pending: 0 },
      { kind: 'vramMiB', total: 98304, free: 38912, headroom: 0, pending: 0 }],
    rows: ['basalt', 'basalt-qwen4'].map((id, i) => ({ id, name: `Basalt · ${target.inferenceSlots[i].models[0]}`,
      backend: '', isLlm: true, memoryBudget: {}, state: enabled.includes(id) ? 'running' : 'stopped' })),
  };
  return <main className={hardware.root}>
    <div style={{ maxWidth: 560, padding: 24, boxSizing: 'border-box' }}>
      <InferenceDeviceCard target={target} panel={panel} headStatus={<ServiceControls panel={panel} onToggle={async (id, action) => {
        setEnabled(ids => action === 'start' ? [...ids, id] : ids.filter(key => key !== id));
      }} />} />
    </div>
    <TooltipLayer />
  </main>;
}

export const Rebecca = {
  tags: ['test'], render: () => <Preview />,
  play: () => captureInRunner('article', 'model-pager'),
};
export const SingleModel = { tags: ['!test'], render: () => <Preview single /> };
