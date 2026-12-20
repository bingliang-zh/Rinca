import { expect, waitFor } from 'storybook/test';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PageLoadingProvider } from '../../../web/shared/src/PageLoadingContext';
import { ChatPage } from '../../../web/app/src/ChatPage';
import { ChatProvider } from '../../../web/app/src/contexts/ChatContext';
import { Layout } from '../../../web/app/src/Layout';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import { historyCacheScope } from '../../../web/app/src/historyCacheScope';
import { fill, one, captureInRunner, withAppearance, runnerViewport } from './acceptance';

const token = 'storybook-chat-fixture';
const historyKey = `ai-proxy-hub.chat.history.${historyCacheScope(token)}`;
const keys = ['ai-proxy-hub.api_key', 'ai-proxy-hub.app.lang', 'ai-proxy-hub.app.accent',
  'ai-proxy-hub.app.appearance', 'ai-proxy-hub.app.sidebar-collapsed', 'ai-proxy-hub.app.sidebar-collapsed:group',
  'ai-proxy-hub.chat.system', 'ai-proxy-hub.chat.model',
  'ai-proxy-hub.chat.reasoning', 'ai-proxy-hub.chat.api-endpoint', 'ai-proxy-hub.chat.display-markdown', historyKey];

function ChatFixture({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const original = window.fetch;
    const saved = keys.map(key => [key, localStorage.getItem(key)] as const);
    const root = document.documentElement, previousStyle = root.style.cssText;
    for (const key of keys) localStorage.removeItem(key);
    localStorage.setItem('ai-proxy-hub.api_key', token);
    localStorage.setItem('ai-proxy-hub.app.lang', 'en');
    localStorage.setItem('ai-proxy-hub.app.accent', 'pink');
    localStorage.setItem('ai-proxy-hub.app.appearance', root.dataset.appAppearance || 'dark');
    window.fetch = async (input, init) => {
      const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
      if (['data:', 'blob:'].includes(target.protocol)) return original(input, init);
      const path = target.pathname;
      if (path === '/api/openai/v1/chat/completions') return new Response(
        'data: {"choices":[{"delta":{"content":"Hello! This is a local Storybook reply."}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } });
      if (path === '/api/chat/history') return new Response('', { status: init?.method === 'PUT' ? 200 : 503 });
      const body = path === '/api/v1/models' ? { object: 'list', data: [{ id: 'gpt-5.5', provider: 'openai',
        supported_endpoints: [{ path: '/chat/completions', protocol: 'openai-chat-completions' }] }] }
        : path === '/api/agent/models' ? { data: [], default_mode_enabled: false }
          : path === '/api/extra' ? {} : null;
      if (!body) throw new Error(`Unexpected Chat fixture request: ${path}`);
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    };
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      window.fetch = original;
      for (const [key, value] of saved) value === null ? localStorage.removeItem(key) : localStorage.setItem(key, value);
      root.style.cssText = previousStyle;
    };
    window.addEventListener('pagehide', restore);
    setReady(true);
    return () => { window.removeEventListener('pagehide', restore); restore(); };
  }, []);
  return ready ? children : null;
}

export default { title: 'App/Chat/Real Page' };
export const Chat = {
  render: () => <ChatFixture><LangProvider><ChatProvider><PageLoadingProvider>
    <MemoryRouter initialEntries={['/chat']}><div data-chat-story style={{ width: '100%', height: '100vh' }}>
      <Routes><Route element={<Layout token={token} onLogout={() => {}} />}>
        <Route path="/chat/*" element={<ChatPage token={token} />} />
      </Route></Routes>
    </div></MemoryRouter>
  </PageLoadingProvider></ChatProvider></LangProvider></ChatFixture>,
  tags: ['test'],
  play: async () => {
    await runnerViewport(1100, 700);
    await waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('.chat-input textarea')?.disabled).toBe(false));
    await waitFor(() => expect(document.querySelector('.chat-controls')?.textContent).toContain('gpt-5.5'));
    for (const appearance of ['dark', 'light'] as const)
      await withAppearance(appearance, () => captureInRunner('[data-chat-story]', `app-chat-empty-${appearance}`));
    await fill(one('.chat-input textarea'), 'Hello from Storybook');
    for (const appearance of ['dark', 'light'] as const)
      await withAppearance(appearance, () => captureInRunner('[data-chat-story]', `app-chat-draft-${appearance}`));
  },
};
