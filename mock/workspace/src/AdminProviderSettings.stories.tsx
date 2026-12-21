import { useLayoutEffect, useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { captureInRunner } from './acceptance';
import { Layout } from '../../../web/admin/src/Layout';
import type { ProviderInfo, ServicesConfig } from '../../../web/admin/src/api';
import { ProvidersCatalog } from '../../../web/admin/src/pages/ProvidersCatalog';
import '../../../web/admin/src/index.module.css';

/* One story per LLM provider settings surface, grouped under
 * Admin/Providers/Settings. Every story drives its real flow through play()
 * and captures screenshot goldens of each meaningful state. All data below
 * is mocked through a fetch stub shaped like the real /admin/api. */
export default { title: 'Admin/Providers/Settings', id: 'admin-provider-settings' };

const selfHostEndpoint = {
  id: 'e-mock', name: 'Qwen local', baseUrl: 'http://qwen.test:8080/v1',
  apiKey: 'endpoint-mock-secret', hasApiKey: true, enabled: true, createdAt: 0, updatedAt: 0, discoveryState: 'ready',
};

const providers: ProviderInfo[] = [
  { id: 'self-host', name: 'Self-Host', configured: true, available: true, catalogModelCount: 2, models: [],
    endpoints: [{ ...selfHostEndpoint, discoveryState: 'ready' }] as any },
  { id: 'azure', name: 'Azure', configured: true, available: true, baseUrl: 'https://llm.test/openai/v1', catalogModelCount: 1,
    models: [{ id: 'gpt-6-luna', supportedEndpoints: ['/chat/completions'] }] },
  { id: 'copilot', name: 'Copilot', configured: true, available: true, catalogModelCount: 1,
    models: [{ id: 'claude-sonnet-5', supportedEndpoints: ['/chat/completions'] }] },
  { id: 'deepseek', name: 'DeepSeek', configured: true, available: true, baseUrl: 'https://api.deepseek.com', catalogModelCount: 1,
    models: [{ id: 'deepseek-v4-flash', supportedEndpoints: ['/chat/completions'] }] },
  { id: 'gemini', name: 'Gemini', configured: true, available: true, baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', catalogModelCount: 2,
    models: [{ id: 'gemini-3.8-flash', supportedEndpoints: ['/chat/completions'] }, { id: 'gemini-3.6-flash', supportedEndpoints: ['/chat/completions'] }] },
  { id: 'openai-codex', name: 'OpenAI Codex', configured: true, available: true, baseUrl: 'https://chatgpt.com/backend-api/codex', catalogModelCount: 1,
    models: [{ id: 'gpt-6.2-codex', supportedEndpoints: ['/chat/completions'] }] },
];

const services: ServicesConfig = {
  deepseek: { apiKey: 'sk-mock-deepseek-key-1234', configured: true, hasKey: true },
  gemini: { endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIzaMock-Key-For-Preview-Only', configured: true, hasKey: true },
  azureLlm: { endpoint: 'https://llm.test', apiKey: 'azure-llm-mock-key', models: ['gpt-6-luna'], configured: true, hasKey: true },
  azure: { endpoint: 'https://foundry.test/openai/v1', apiKey: 'foundry-mock-key', configured: true, hasKey: true, imageModels: ['gpt-image-3'], ttsModels: [] },
  azureSpeech: { region: 'eastus', apiKey: 'speech-mock-key', configured: true, hasKey: true },
  comfyui: { baseUrl: 'http://127.0.0.1:8188', configured: true },
  comfyuiOps: { baseUrl: 'http://127.0.0.1:18191', apiKey: 'ops-mock-token', hasToken: true, configured: true },
} as ServicesConfig;

const deviceLogin = {
  verificationUrl: 'https://example.test/device', userCode: 'MOCK-1234',
  expiresAt: Date.now() + 15 * 60_000, configured: true,
};

function installFetch() {
  const original = window.fetch;
  const subscriptions: Record<string, 'disconnected' | 'pending'> = { copilot: 'disconnected', 'openai-codex': 'disconnected' };
  const respond = (body: unknown, status = 200) => Response.json(body, { status });
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !(url.pathname === '/health' || url.pathname.startsWith('/admin/api/'))) {
      return original.call(window, input as RequestInfo, init);
    }
    const method = init?.method ?? 'GET';
    if (url.pathname === '/health') return respond({ status: 'ok', accessMode: 'authenticated' });
    if (url.pathname === '/admin/api/providers') return respond(providers);
    if (url.pathname === '/admin/api/services') return respond(services);
    if (url.pathname === '/admin/api/providers/self-host/endpoints') return respond([selfHostEndpoint]);
    const endpointPing = url.pathname.match(/^\/admin\/api\/providers\/self-host\/endpoints(\/[^/]+)?\/ping$/);
    if (endpointPing) return respond({ provider: 'self-host', target: 'Qwen local', ok: true, checkedAt: new Date().toISOString(), durationMs: 180, detail: 'Connection succeeded; model catalog refreshed.', modelCount: 2 });
    const providerPing = url.pathname.match(/^\/admin\/api\/providers\/([a-z-]+)\/ping$/);
    if (providerPing) {
      const providerId = providerPing[1];
      const modelCount = providers.find((row) => row.id === providerId)?.catalogModelCount ?? 0;
      return respond({ results: [{ provider: providerId, target: providerId, ok: true, checkedAt: new Date().toISOString(), durationMs: 210, detail: 'Connection succeeded; model catalog refreshed. Inference was not tested.', modelCount }] });
    }
    const login = url.pathname.match(/^\/admin\/api\/providers\/(copilot|openai-codex)\/login(\/cancel)?$/);
    if (login) {
      const [, providerId, cancel] = login;
      if (cancel) {
        subscriptions[providerId] = 'disconnected';
        return respond({ configured: true, status: 'disconnected' });
      }
      if (method === 'DELETE') subscriptions[providerId] = 'disconnected';
      else if (method === 'POST') subscriptions[providerId] = 'pending';
      else if (method === 'GET' && subscriptions[providerId] === 'pending') return respond({ ...deviceLogin, status: 'pending' });
      return respond({ configured: true, status: subscriptions[providerId] === 'pending' ? 'pending' : 'disconnected',
        ...(subscriptions[providerId] === 'pending' ? { verificationUrl: deviceLogin.verificationUrl, userCode: deviceLogin.userCode, expiresAt: deviceLogin.expiresAt } : {}) });
    }
    return respond({ error: 'Not available in this preview' }, 404);
  };
  return () => { window.fetch = original; };
}

/** Real ProvidersCatalog under a mocked admin API; suppresses the device-login
 *  popup so play() can drive the pending state inside the iframe. */
function Harness() {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const restoreFetch = installFetch();
    const originalOpen = window.open;
    window.open = () => null;
    setReady(true);
    return () => { restoreFetch(); window.open = originalOpen; };
  }, []);
  if (!ready) return null;
  return <MemoryRouter initialEntries={['/providers']}>
    <Routes>
      <Route element={<Layout />}>
        <Route path="/providers/*" element={<ProvidersCatalog />} />
      </Route>
    </Routes>
  </MemoryRouter>;
}

async function openSettings(canvasElement: HTMLElement, providerName: string) {
  const trigger = await within(canvasElement).findByRole('button', { name: `Open ${providerName} settings` });
  await userEvent.click(trigger);
  return within(document.body).findByRole('dialog', { name: `${providerName} settings` });
}

async function capturePingSuccess(dialog: HTMLElement, slug: string) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Ping' }));
  await within(dialog).findByRole('img', { name: 'Ping succeeded' });
  (document.activeElement as HTMLElement | null)?.blur();
  await captureInRunner(dialog, `${slug}-ping-ok`);
}

async function captureKeyStates(dialog: HTMLElement, keyLabel: string, slug: string) {
  await within(dialog).findByLabelText(keyLabel, { exact: true });
  (document.activeElement as HTMLElement | null)?.blur();
  await captureInRunner(dialog, `${slug}-key-hidden`);
  await userEvent.click(within(dialog).getByRole('button', { name: `Show ${keyLabel}` }));
  await within(dialog).findByLabelText(`Hide ${keyLabel}`, { exact: true });
  (document.activeElement as HTMLElement | null)?.blur();
  await captureInRunner(dialog, `${slug}-key-shown`);
  await userEvent.click(within(dialog).getByRole('button', { name: `Hide ${keyLabel}` }));
}

async function captureSubscriptionFlow(canvasElement: HTMLElement, providerName: string, slug: string) {
  const dialog = await openSettings(canvasElement, providerName);
  await within(dialog).findByRole('button', { name: 'Connect' });
  (document.activeElement as HTMLElement | null)?.blur();
  await captureInRunner(dialog, `${slug}-disconnected`);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Connect' }));
  await within(dialog).findByText('Code:');
  await captureInRunner(dialog, `${slug}-waiting`);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await within(dialog).findByRole('button', { name: 'Connect' });
}

export const Azure = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const dialog = await openSettings(canvasElement, 'Azure');
    await captureKeyStates(dialog, 'Azure API key', 'azure');
    await capturePingSuccess(dialog, 'azure');
  },
};

export const Copilot = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await captureSubscriptionFlow(canvasElement, 'Copilot', 'copilot');
    const dialog = await openSettings(canvasElement, 'Copilot');
    await capturePingSuccess(dialog, 'copilot');
  },
};

export const DeepSeek = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const dialog = await openSettings(canvasElement, 'DeepSeek');
    await captureKeyStates(dialog, 'DeepSeek API key', 'deepseek');
    await capturePingSuccess(dialog, 'deepseek');
  },
};

export const Gemini = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const dialog = await openSettings(canvasElement, 'Gemini');
    await captureKeyStates(dialog, 'Gemini API key', 'gemini');
    await capturePingSuccess(dialog, 'gemini');
  },
};

export const OpenAiCodex = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    await captureSubscriptionFlow(canvasElement, 'OpenAI Codex', 'openai-codex');
    const dialog = await openSettings(canvasElement, 'OpenAI Codex');
    await capturePingSuccess(dialog, 'openai-codex');
  },
};

export const SelfHost = {
  render: () => <Harness />,
  tags: ['test'],
  play: async ({ canvasElement }: { canvasElement: HTMLElement }) => {
    const trigger = await within(canvasElement).findByRole('button', { name: 'Open Self-Host settings' });
    await userEvent.click(trigger);
    const manager = await within(document.body).findByRole('dialog', { name: 'Self-host' });
    await within(manager).findByText('Qwen local');
    (document.activeElement as HTMLElement | null)?.blur();
    await captureInRunner(manager, 'selfhost-manager');
    await userEvent.click(within(manager).getByRole('button', { name: 'Settings' }));
    const editor = await within(document.body).findByRole('dialog', { name: 'Self-host endpoint settings' });
    await captureKeyStates(editor, 'API key', 'selfhost');
    await capturePingSuccess(editor, 'selfhost');
  },
};
