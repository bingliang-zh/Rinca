import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { preferredLanguage } from '../../../web/shared/src/language';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import { ServiceControls, type ManualPanel } from '../../../web/admin/src/components/ServiceControlPanel';
import hardware from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { deviceTarget } from './adminEngineDeviceFixture';
import styles from './AdminEnginePager.module.css';

export default { title: 'Admin/Engine Pager', tags: ['!test'] };

const engines = [
  { id: 'basalt', name: 'Basalt · Qwen3.8 Flash Next', model: 'qwen3.8-flash-next' },
  { id: 'basalt-qwen4', name: 'Basalt · Qwen4 35B A3B', model: 'Qwen4-35B-A3B' },
];

function Chevron({ left = false }) {
  return <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden>
    <path d={left ? 'M12 5l-5 5 5 5' : 'M8 5l5 5-5 5'} fill="none" stroke="currentColor" strokeWidth="1.6" />
  </svg>;
}

function Preview({ initial = 0, single = false }) {
  const [selected, select] = useState(engines[initial].id);
  const [enabled, setEnabled] = useState(single ? ['basalt'] : engines.map(e => e.id));
  const active = engines.filter(e => enabled.includes(e.id));
  const index = Math.max(0, active.findIndex(e => e.id === selected));
  const page = active[index];
  const zh = preferredLanguage() === 'zh';
  const target = deviceTarget();
  const sample = target.inferenceSlots[0];
  target.inferenceSlots = page ? [{ ...sample, endpointId: page.id, endpointName: page.name.split(' · ')[1], backend: 'basalt', backendLabel: 'Basalt',
    models: [page.model], ...(page.id === 'basalt-qwen4' && {
      contextLength: 131072, phase: 'idle' as const, running: 0,
      prefill: { ...sample.prefill!, value: 31200 }, prefillPeak: 32715,
      decode: { ...sample.decode!, value: 385 }, decodePeak: 1080,
    }),
  }] : [];
  const panel: ManualPanel = {
    pools: [{ kind: 'ramMiB', total: 131072, free: 69632, headroom: 0, pending: 0 },
      { kind: 'vramMiB', total: 98304, free: 38912, headroom: 0, pending: 0 }],
    rows: engines.map(({ id, name }) => ({ id, name, backend: '', isLlm: true, memoryBudget: {},
      state: enabled.includes(id) ? 'running' : 'stopped' })),
  };
  // Mock only: mount the pager inside the real slot header without changing the Admin component.
  const preview = useRef<HTMLDivElement>(null);
  const [header, setHeader] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setHeader(preview.current?.querySelector('section > header') ?? null);
  }, [page?.id]);
  return <main className={hardware.root}>
    <div className={styles.frame}>
      <div ref={preview} className={styles.preview}>
        <InferenceDeviceCard target={target} headStatus={<ServiceControls panel={panel} onToggle={async (id, action) => {
          setEnabled(ids => action === 'start' ? [...ids, id] : ids.filter(key => key !== id));
          if (action === 'stop' && selected === id) select(active.find(e => e.id !== id)?.id ?? '');
        }} />} />
        {header && active.length > 1 && createPortal(<nav className={styles.arrows} aria-label={zh ? '切换模型' : 'Switch model'}>
          <button type="button" disabled={!index} aria-label={zh ? '上一个模型' : 'Previous model'} onClick={() => select(active[index - 1].id)}><Chevron left /></button>
          <span aria-live="polite">{index + 1} <span>/ {active.length}</span></span>
          <button type="button" disabled={index === active.length - 1} aria-label={zh ? '下一个模型' : 'Next model'} onClick={() => select(active[index + 1].id)}><Chevron /></button>
        </nav>, header)}
      </div>
    </div>
    <TooltipLayer />
  </main>;
}

export const Rebecca = { render: () => <Preview /> };
export const Qwen4 = { render: () => <Preview initial={1} /> };
export const SingleModel = { render: () => <Preview single /> };
