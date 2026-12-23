import { useEffect, useState } from 'react';
import { TooltipLayer } from '../../../web/shared/src/components/TooltipLayer';
import { InferenceDeviceCard } from '../../../web/admin/src/components/InferenceDeviceCard';
import hardwareStyles from '../../../web/admin/src/pages/HardwareMonitor.module.css';
import '../../../web/admin/src/index.module.css';
import { probes, previewTarget } from './engineIdentityFixture';

export default { title: 'Admin/Engine Identity', tags: ['!test'] };

function Preview({ id, unified }: { id: keyof typeof probes; unified: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const target = previewTarget(probes[id], unified, now);
  return <main className={hardwareStyles.root}>
    <div style={{ padding: 24, maxWidth: 500 }}>
      <InferenceDeviceCard target={target} />
    </div>
    <TooltipLayer />
  </main>;
}

export const Basalt = { render: () => <Preview id="basalt" unified={false} /> };
export const TensorFold = { render: () => <Preview id="tensorfold" unified /> };
export const Strata = { render: () => <Preview id="strata" unified={false} /> };
export const Vllm = { name: 'vLLM', render: () => <Preview id="vllm" unified /> };
export const Sglang = { name: 'SGLang', render: () => <Preview id="sglang" unified={false} /> };
export const LlamaCpp = { name: 'llama.cpp', render: () => <Preview id="llamaCpp" unified /> };
export const UnknownOwner = { render: () => <Preview id="generic" unified={false} /> };
export const ComfyUI = { name: 'ComfyUI · not LLM', render: () => <Preview id="comfy" unified={false} /> };
export const BreezeTts = { name: 'Breeze TTS · not LLM', render: () => <Preview id="breeze" unified={false} /> };
