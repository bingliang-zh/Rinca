import { useLayoutEffect, useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { captureInRunner, one, settle } from './acceptance';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Layout } from '../../../web/admin/src/Layout';
import type { ProviderInfo, ServicesConfig } from '../../../web/admin/src/api';
import { ProvidersCatalog } from '../../../web/admin/src/pages/ProvidersCatalog';
import '../../../web/admin/src/index.module.css';

export default { title: 'Admin/Providers/Default Model' };

/* The LLM catalog header carries the admin-configurable default LLM model:
   a selector listing the current catalog models plus the saved value, and a
   Save button left of the diagnostics/Ping row. Requests that omit `model`
   or name the reserved `default` selector route to this model. */

const providers: ProviderInfo[] = [
  { id: 'self-host', name: 'Self-Host', configured: true, available: true, catalogModelCount: 2,
    models: [{ id: 'gemma-3', supportedEndpoints: ['/chat/completions'] }, { id: 'qwen-30b', supportedEndpoints: ['/chat/completions'] }] },
  { id: 'azure', name: 'Azure', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'copilot', name: 'Copilot', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'deepseek', name: 'DeepSeek', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'gemini', name: 'Gemini', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'openai-codex', name: 'OpenAI Codex', configured: false, available: false, catalogModelCount: 0, models: [] },
];

const servicesFixture = (defaultLlmModel: string): ServicesConfig => ({
  deepseek: { configured: false, hasKey: false },
  azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] },
  azureSpeech: { region: '', configured: false, hasKey: false },
  comfyui: { baseUrl: '', configured: false },
  comfyuiOps: { baseUrl: '', hasToken: false, configured: false },
  defaultLlmModel,
} as ServicesConfig);

function installFetch(initial: ServicesConfig) {
  const original = window.fetch;
  let saved = initial;
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !(url.pathname === '/health' || url.pathname.startsWith('/admin/api/'))) {
      return original.call(window, input as RequestInfo, init);
    }
    if (url.pathname === '/health') return Response.json({ status: 'ok', accessMode: 'authenticated' });
    if (url.pathname === '/admin/api/providers') return Response.json(providers);
    if (url.pathname === '/admin/api/services') {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { defaultLlmModel?: string };
        saved = { ...saved, defaultLlmModel: body.defaultLlmModel ?? saved.defaultLlmModel ?? '' };
      }
      return Response.json(saved);
    }
    return Response.json({ error: 'Not available in this preview' }, { status: 404 });
  };
  return () => { window.fetch = original; };
}

function DefaultModelPreview({ defaultLlmModel }: { defaultLlmModel: string }) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => installFetch(servicesFixture(defaultLlmModel)), [defaultLlmModel]);
  useLayoutEffect(() => setReady(true), []);
  if (!ready) return null;
  return <MemoryRouter initialEntries={['/providers']}>
    <Routes>
      <Route element={<Layout />}>
        <Route path="/providers/*" element={<ProvidersCatalog />} />
      </Route>
    </Routes>
  </MemoryRouter>;
}

async function headerReady() {
  await within(document.body).findByLabelText('Default LLM model');
  (document.activeElement as HTMLElement | null)?.blur();
  await settle();
}

const header = () => one<HTMLElement>('[data-default-model-control]').parentElement as HTMLElement;

/** One story, two screenshot goldens: the header with no default model set,
 *  then after selecting a catalog model and saving it through the real
 *  services PATCH round-trip. */
export const HeaderSelector = {
  render: () => <DefaultModelPreview defaultLlmModel="" />,
  tags: ['test'],
  play: async () => {
    await headerReady();
    await captureInRunner(header(), 'default-model-empty');
    const input = await within(document.body).findByLabelText('Default LLM model');
    await userEvent.clear(input);
    await userEvent.type(input, 'gemma-3');
    (document.activeElement as HTMLElement | null)?.blur();
    await userEvent.click(within(document.body).getByRole('button', { name: 'Apply' }));
    await within(document.body).findByRole('button', { name: "Apply" });
    await settle();
    (document.activeElement as HTMLElement | null)?.blur();
    await captureInRunner(header(), 'default-model-saved');
  },
};
