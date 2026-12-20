import { useLayoutEffect, useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { captureInRunner } from './acceptance';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Layout } from '../../../web/admin/src/Layout';
import type { ProviderInfo, ServicesConfig } from '../../../web/admin/src/api';
import { ProvidersCatalog } from '../../../web/admin/src/pages/ProvidersCatalog';
import { PreflightCoverageDialog, DEFAULT_PREFLIGHT_PROFILES } from '../../../web/admin/src/components/PreflightCoverageDialog';
import '../../../web/admin/src/index.module.css';

export default { title: 'Admin/Providers/Gemini Mock' };

/* Mock fixtures for the planned Gemini (Google AI Studio) LLM provider.
 * Shapes mirror the real /admin/api fixtures; the server-side implementation
 * lands after the UX is confirmed in this preview. */

const geminiModels = [
  { id: 'gemini-3.8-flash', supportedEndpoints: ['/chat/completions'] },
  { id: 'gemini-3.6-flash', supportedEndpoints: ['/chat/completions'] },
  { id: 'gemini-3.5-flash-lite', supportedEndpoints: ['/chat/completions'] },
];

const providers: ProviderInfo[] = [
  { id: 'self-host', name: 'Self-Host', configured: true, available: true, catalogModelCount: 2, models: [], endpoints: [{ id: 'e1', name: 'Qwen local', baseUrl: 'http://qwen.test:8080/v1', enabled: true, hasApiKey: true, createdAt: 0, updatedAt: 0 }] as any },
  { id: 'azure', name: 'Azure', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'copilot', name: 'Copilot', configured: false, available: false, catalogModelCount: 0, models: [] },
  { id: 'deepseek', name: 'DeepSeek', configured: false, available: false, catalogModelCount: 0, models: [], unavailableReason: 'DeepSeek API key is not configured' },
  {
    id: 'gemini', name: 'Gemini', configured: true, available: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    lastCheckedAt: new Date('2026-12-19T09:00:00Z').toISOString(),
    lastSuccessfulCatalogAt: new Date('2026-12-19T09:00:00Z').toISOString(),
    catalogModelCount: geminiModels.length, models: geminiModels,
  },
  { id: 'openai-codex', name: 'OpenAI Codex', configured: false, available: false, baseUrl: 'https://chatgpt.com/backend-api/codex', catalogModelCount: 0, models: [] },
];

const servicesBase = {
  deepseek: { configured: false, hasKey: false },
  azure: { endpoint: '', configured: false, hasKey: false, imageModels: [], ttsModels: [] },
  azureSpeech: { region: '', configured: false, hasKey: false },
  comfyui: { baseUrl: '', configured: false },
  comfyuiOps: { baseUrl: '', hasToken: false, configured: false },
};

const servicesConfigured = { ...servicesBase, gemini: { endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: 'AIzaMock-Key-For-Preview-Only', configured: true, hasKey: true } } as ServicesConfig;
const servicesUnconfigured = { ...servicesBase, gemini: { endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKey: '', configured: false, hasKey: false } } as ServicesConfig;

function installFetch(services: ServicesConfig) {
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !(url.pathname === '/health' || url.pathname.startsWith('/admin/api/'))) {
      return original.call(window, input as RequestInfo, init);
    }
    if (url.pathname === '/health') return Response.json({ status: 'ok', accessMode: 'authenticated' });
    if (url.pathname === '/admin/api/providers') return Response.json(providers);
    if (url.pathname === '/admin/api/services') {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as { geminiApiKey?: string | null; geminiBaseUrl?: string };
        const saved = body.geminiApiKey !== undefined && body.geminiApiKey !== null && String(body.geminiApiKey) !== '';
        return Response.json({ ...services, gemini: { ...services.gemini as object, apiKey: saved ? String(body.geminiApiKey) : '', hasKey: saved, configured: saved } });
      }
      return Response.json(services);
    }
    if (url.pathname.startsWith('/admin/api/providers/gemini/ping')) {
      return Response.json({ results: [{ provider: 'gemini', target: 'gemini', ok: true, checkedAt: new Date().toISOString(), durationMs: 212, detail: 'Connection succeeded; model catalog refreshed. Inference was not tested.', modelCount: geminiModels.length }] });
    }
    return Response.json({ error: 'Not available in this preview' }, { status: 404 });
  };
  return () => { window.fetch = original; };
}

/** Renders the real ProvidersCatalog; optionally auto-opens the Gemini settings
 *  modal by clicking its real gear trigger once diagnostics rows are painted. */
function GeminiProviders({ services, autoOpenSettings = false }: { services: ServicesConfig; autoOpenSettings?: boolean }) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => installFetch(services), [services]);
  useLayoutEffect(() => setReady(true), []);
  useLayoutEffect(() => {
    if (!ready || !autoOpenSettings) return;
    const timer = setInterval(() => {
      const gear = document.querySelector('[data-provider-id="gemini"] .provider-settings-trigger');
      if (gear) { gear.dispatchEvent(new MouseEvent('click', { bubbles: true })); clearInterval(timer); }
    }, 50);
    return () => clearInterval(timer);
  }, [ready, autoOpenSettings]);
  if (!ready) return null;
  return <MemoryRouter initialEntries={['/providers']}>
    <Routes>
      <Route element={<Layout />}>
        <Route path="/providers/*" element={<ProvidersCatalog />} />
      </Route>
    </Routes>
  </MemoryRouter>;
}

export const LlmListWithGemini = {
  render: () => <GeminiProviders services={servicesConfigured} />,
  tags: ['!test'],
};

export const SettingsKeyConfigured = {
  render: () => <GeminiProviders services={servicesConfigured} autoOpenSettings />,
  tags: ['!test'],
};

export const SettingsKeyMissing = {
  render: () => <GeminiProviders services={servicesUnconfigured} autoOpenSettings />,
  tags: ['!test'],
};

/** One story, two screenshot goldens: the API key field rendered with the
 *  secret hidden (password dots, dim eye) and after revealing it via the
 *  in-field MUI eye toggle (plaintext, bright eye). */
export const SettingsKeyReveal = {
  render: () => <GeminiProviders services={servicesConfigured} autoOpenSettings />,
  tags: ['test'],
  play: async () => {
    const dialog = await within(document.body).findByRole('dialog', { name: 'Gemini settings' });
    await within(dialog).findByLabelText('Gemini API key');
    (document.activeElement as HTMLElement | null)?.blur();
    await captureInRunner(dialog, 'gemini-key-hidden');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Show Gemini API key' }));
    await within(dialog).findByLabelText('Hide Gemini API key');
    (document.activeElement as HTMLElement | null)?.blur();
    await captureInRunner(dialog, 'gemini-key-shown');
  },
};

export const PreflightCoverage = {
  render: () => <PreflightCoverageDialog open
    providers={providers}
    profiles={DEFAULT_PREFLIGHT_PROFILES} loading={false}
    onChange={() => undefined} onClose={() => undefined} onStart={() => undefined} />,
  tags: ['!test'],
};
