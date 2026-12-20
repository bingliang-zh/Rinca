import { useLayoutEffect, useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { Layout } from '../../../web/admin/src/Layout';
import type { ProviderInfo } from '../../../web/admin/src/api';
import { ProvidersCatalog } from '../../../web/admin/src/pages/ProvidersCatalog';
import '../../../web/admin/src/index.module.css';

export default { title: 'Admin/Providers/Real Page' };

const providers: ProviderInfo[] = [{
  id: 'azure', name: 'Azure', configured: true, available: true, catalogModelCount: 1,
  models: [{ id: 'fixture-chat-model', supportedEndpoints: ['chat/completions'] }],
}];

function Preview() {
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const original = window.fetch;
    const fixtures: Record<string, unknown> = {
      '/health': { status: 'ok', accessMode: 'authenticated' },
      '/admin/api/providers': providers,
    };
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, window.location.href);
      if (url.origin === window.location.origin && (url.pathname === '/health' || url.pathname.startsWith('/admin/api/'))) {
        return Object.hasOwn(fixtures, url.pathname)
          ? Response.json(fixtures[url.pathname])
          : Response.json({ error: 'Not available in this preview' }, { status: 404 });
      }
      return original.call(window, input, init);
    };
    setReady(true);
    return () => { window.fetch = original; };
  }, []);
  if (!ready) return null;
  return <MemoryRouter initialEntries={['/providers']}><Routes>
    <Route element={<Layout />}>
      <Route path="/providers/*" element={<ProvidersCatalog />} />
    </Route>
  </Routes></MemoryRouter>;
}

export const NarrowLlm = {
  render: () => <Preview />,
  tags: ['!test'], // Interactive preview; the Admin browser suite checks overflow.
  parameters: { viewport: { options: {
    phone320: { name: 'Phone · 320px', styles: { width: '320px', height: '568px' } },
  } } },
  globals: { viewport: { value: 'phone320', isRotated: false } },
};
