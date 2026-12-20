import type { AdminPreflightJobSnapshot, PreflightProfiles, PreflightReport } from './preflightTypes';

/** Use the same authenticated HTTP entry point as the Dashboard; never open SQLite. */
export async function runOnlinePreflight(options: {
  baseUrl: string;
  cookie?: string;
  profiles?: PreflightProfiles;
  pollMs?: number;
}): Promise<PreflightReport> {
  const baseUrl = new URL(options.baseUrl);
  if (!['http:', 'https:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password) {
    throw new Error('Preflight requires an HTTP(S) base URL without embedded credentials.');
  }
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (options.cookie) headers.Cookie = options.cookie;
  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(new URL(path, baseUrl).href, {
      ...init,
      headers: { ...headers, ...init.headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    if ((response.status >= 300 && response.status < 400) || response.status === 401) {
      throw new Error('An authenticated Admin session is required; set AI_PROXY_HUB_ADMIN_COOKIE.');
    }
    if (!response.ok) throw new Error(`Online preflight request failed: HTTP ${response.status}.`);
    return response.json();
  }
  const { csrfToken } = await request<{ csrfToken: string }>('/admin/api/csrf');
  if (typeof csrfToken !== 'string' || !csrfToken) throw new Error('Admin API returned no CSRF token.');
  let snapshot: AdminPreflightJobSnapshot = await request<AdminPreflightJobSnapshot>('/admin/api/preflight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ profiles: options.profiles }),
  });
  const runId = snapshot.runId;
  if (!runId) throw new Error('Admin API returned no preflight run id.');
  while (snapshot.phase === 'running') {
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 1000));
    snapshot = await request<AdminPreflightJobSnapshot>('/admin/api/preflight');
    if (snapshot.runId !== runId) throw new Error('The observed preflight run was replaced by another run.');
  }
  if (snapshot.phase !== 'completed' || !snapshot.report) {
    throw new Error(snapshot.error || `Preflight ended in phase ${snapshot.phase}.`);
  }
  return snapshot.report;
}
