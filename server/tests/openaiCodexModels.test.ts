import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetCodexClientVersionCacheForTests,
  resolveCodexClientVersion,
} from '../src/openaiCodexModels';
afterEach(() => {
  delete process.env.CODEX_CLIENT_VERSION;
  resetCodexClientVersionCacheForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
// Adapted to ai-proxy-hub's configuration boundary from the Apache-2.0
// openai-oauth model-catalog tests at ec7dab2f.
describe('OpenAI Codex model discovery version', () => {
  it('ignores a legacy client-version env override', async () => {
    process.env.CODEX_CLIENT_VERSION = '0.200.0';
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tag_name: 'rust-v0.159.3', draft: false, prerelease: false })));
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.159.3');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it('resolves and caches the latest stable GitHub release version', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ tag_name: 'rust-v0.159.3', draft: false, prerelease: false }), {
      headers: { 'content-type': 'application/json' },
    }));
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.159.3');
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.159.3');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.github.com/repos/openai/codex/releases/latest',
      expect.objectContaining({ headers: { accept: 'application/vnd.github+json' } }),
    );
  });
  it('uses a verified semantic fallback when the GitHub release is unavailable', async () => {
    const warning = vi.fn();
    const fetchImpl = vi.fn(async () => { throw new Error('network unavailable'); });
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.162.1');
    expect(warning).toHaveBeenCalledOnce();
  });
  it.each([
    { tag_name: 'rust-v0.159.3', draft: true, prerelease: false },
    { tag_name: 'rust-v0.159.3', draft: false, prerelease: true },
    ...['rust-v0.160.0-alpha.1', 'rust-v0.160.0-beta.1', 'rust-v0.160.0-rc.1',
      'rust-v0.159.3+build', 'v0.159.3', '0.159.3', 'prefix-rust-v0.159.3',
      'rust-v0.159.3\n', 'rust-v01.159.3'].map(tag_name => ({ tag_name, draft: false, prerelease: false })),
    { tag_name: 'rust-v0.159.3' },
    { tag_name: 159, draft: false, prerelease: false },
    null,
  ])('rejects invalid or non-stable release metadata: %j', async (release) => {
    const warning = vi.fn();
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(release)));
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.162.1');
    expect(warning).toHaveBeenCalledOnce();
  });
  it('falls back when GitHub rejects the request', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 403 }));
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.162.1');
  });
  it('retries a cold-start fallback after exactly five minutes and caches recovery for one hour', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValue(new Response(JSON.stringify({ tag_name: 'rust-v0.163.0', draft: false, prerelease: false })));
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.162.1');
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.162.1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.163.0');
    vi.advanceTimersByTime(60 * 60 * 1000 - 1);
    await expect(resolveCodexClientVersion({ fetchImpl })).resolves.toBe('0.163.0');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
  it.each(['network', 'http', 'metadata'])('retains the last successful version across repeated %s failures', async (failure) => {
    vi.useFakeTimers();
    const warning = vi.fn();
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ tag_name: 'rust-v0.163.0', draft: false, prerelease: false })));
    if (failure === 'network') fetchImpl.mockRejectedValue(new Error('network unavailable'));
    else fetchImpl.mockImplementation(async () => new Response('{}', { status: failure === 'http' ? 403 : 200 }));
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.163.0');
    vi.advanceTimersByTime(60 * 60 * 1000);
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.163.0');
    vi.advanceTimersByTime(5 * 60 * 1000 - 1);
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.163.0');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await expect(resolveCodexClientVersion({ fetchImpl, onWarning: warning })).resolves.toBe('0.163.0');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(warning).toHaveBeenLastCalledWith(expect.stringContaining('0.163.0'));
  });
  it('stops waiting for a shared GitHub release lookup when the caller is aborted', async () => {
    let release: (() => void) | undefined;
    const fetchImpl = vi.fn(() => new Promise<Response>((resolve) => {
      release = () => resolve(new Response(JSON.stringify({ tag_name: 'rust-v0.159.3', draft: false, prerelease: false })));
    }));
    const first = resolveCodexClientVersion({ fetchImpl });
    const controller = new AbortController();
    const second = resolveCodexClientVersion({ fetchImpl, signal: controller.signal });
    controller.abort(new Error('Preflight cancelled.'));
    await expect(second).rejects.toThrow('Preflight cancelled.');
    release?.();
    await expect(first).resolves.toBe('0.159.3');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
