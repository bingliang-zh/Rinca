// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';

vi.mock('./App', () => ({
  App: ({ token, onLogout }: { token: string; onLogout: () => void; trustedLan?: boolean }) => (
    <div><span data-testid="app-shell">{token}</span><button aria-label="Log out" onClick={onLogout} /></div>
  ),
}));
vi.mock('./config', () => ({ clearConfigCache: vi.fn() }));

import { Root } from './Root';
import { clearConfigCache } from './config';

const STALE = 'cpx_stalekey';

function jsonResponse(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function stubServer(extraStatus: number) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith('/health')) return jsonResponse(200, { ok: true });
    if (url.endsWith('/api/image/config')) return jsonResponse(extraStatus, { image: { models: [], defaultModel: '' } });
    return jsonResponse(200, {});
  }));
}

describe('Root stale-token recovery', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(clearConfigCache).mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('logs out to the login page with an explanation when the stored token is rejected (401)', async () => {
    stubServer(401);
    localStorage.setItem('ai-proxy-hub.api_key', STALE);
    const view = render(<Root />);

    await waitFor(() => {
      expect(view.queryByTestId('app-shell')).toBeNull();
      expect(view.queryByPlaceholderText('cpx_...')).toBeTruthy();
    });
    await waitFor(() => {
      expect(view.container.textContent).toContain('This API key is no longer valid. Please enter a new one.');
    });
    expect(localStorage.getItem('ai-proxy-hub.api_key')).toBeNull();
  });

  it('drops the stored key when trusted-LAN auth is enabled', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/health')) return jsonResponse(200, { ok: true, accessMode: 'trusted-lan' });
      return jsonResponse(200, {});
    }));
    localStorage.setItem('ai-proxy-hub.api_key', STALE);
    const view = render(<Root />);

    await waitFor(() => expect(view.getByTestId('app-shell').textContent).toBe(''));
    expect(localStorage.getItem('ai-proxy-hub.api_key')).toBeNull();
  });

  it('keeps the app open when the probe succeeds', async () => {
    stubServer(200);
    localStorage.setItem('ai-proxy-hub.api_key', STALE);
    const view = render(<Root />);
    await waitFor(() => expect(view.queryByTestId('app-shell')?.textContent).toBe(STALE));
  });

  it('keeps the app open on transient probe errors (non-401) instead of logging out', async () => {
    stubServer(500);
    localStorage.setItem('ai-proxy-hub.api_key', STALE);
    const view = render(<Root />);
    await waitFor(() => expect(view.queryByTestId('app-shell')?.textContent).toBe(STALE));
  });

  it('drops cached catalog state when the user logs out', async () => {
    stubServer(200);
    localStorage.setItem('ai-proxy-hub.api_key', STALE);
    const view = render(<Root />);
    await waitFor(() => expect(view.queryByTestId('app-shell')?.textContent).toBe(STALE));

    fireEvent.click(view.getByRole('button', { name: 'Log out' }));

    expect(clearConfigCache).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem('ai-proxy-hub.api_key')).toBeNull();
  });
});
