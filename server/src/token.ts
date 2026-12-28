import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { configureUpstreamRequest, readUpstreamBody } from './upstream';

function dataDir(): string {
  return process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data');
}

function credentialsPath(): string {
  return path.join(dataDir(), 'credentials.json');
}

interface Credentials {
  githubToken?: string;
}

interface CopilotToken {
  token: string;
  expires_at: number;
}

let cachedToken: CopilotToken | null = null;
let cachedBaseUrl: string | null = null;

let cachedCredentials: { file: string; mtimeMs: number; size: number; data: Credentials } | null = null;

export function clearCopilotTokenCache(): void {
  cachedToken = null;
  cachedBaseUrl = null;
  cachedCredentials = null;
}

export function loadCredentials(): Credentials {
  const file = credentialsPath();
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cachedCredentials = null;
    throw new Error(
      'No GitHub token saved. Connect GitHub Copilot from the Admin dashboard.'
    );
  }
  if (
    cachedCredentials
    && cachedCredentials.file === file
    && cachedCredentials.mtimeMs === stat.mtimeMs
    && cachedCredentials.size === stat.size
  ) {
    return cachedCredentials.data;
  }
  const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as Credentials;
  cachedCredentials = { file, mtimeMs: stat.mtimeMs, size: stat.size, data };
  return data;
}

export function hasCopilotCredentials(): boolean {
  try {
    const creds = loadCredentials();
    return typeof creds.githubToken === 'string' && creds.githubToken.trim().length > 0;
  } catch {
    return false;
  }
}

function httpsGet(url: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = https.request(
      { hostname: parsed.hostname, path: parsed.pathname + parsed.search, method: 'GET', headers },
      (res) => {
        void readUpstreamBody(res, 1 * 1024 * 1024).then((body) => resolve(body.toString('utf8')), reject);
      }
    );
    configureUpstreamRequest(req);
    req.on('error', reject);
    req.end();
  });
}

export async function getCopilotToken(): Promise<string> {
  if (cachedToken && Date.now() / 1000 < cachedToken.expires_at - 300) {
    return cachedToken.token;
  }

  const creds = loadCredentials();
  if (!creds.githubToken) {
    throw new Error('No GitHub token saved. Connect GitHub Copilot from the Admin dashboard.');
  }

  const raw = await httpsGet('https://api.github.com/copilot_internal/v2/token', {
    Authorization: `Bearer ${creds.githubToken}`,
    'Editor-Version': 'vscode/1.104.1',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'User-Agent': 'GitHubCopilotChat/0.26.7',
  });

  let data: any;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Copilot token endpoint returned non-JSON (first 200 chars): ${raw.slice(0, 200)}`);
  }
  if (typeof data?.token !== 'string') {
    // Surface GitHub's own error message when present so the operator can act
    // on it (e.g. "Bad credentials", "no_copilot_access", subscription expired).
    const detail = data?.message ?? data?.error ?? JSON.stringify(data).slice(0, 200);
    throw new Error(`Copilot token endpoint did not return a token: ${detail}`);
  }
  cachedToken = { token: data.token, expires_at: data.expires_at };

  // Parse base URL from token and validate host against an allowlist to prevent
  // SSRF via a compromised/malicious token leaking the Copilot bearer to an
  // attacker-controlled endpoint.
  const match = data.token.match(/proxy-ep=([^;\s]+)/);
  if (match) {
    const candidate = 'https://' + match[1].replace('proxy.', 'api.');
    let hostname: string;
    try {
      hostname = new URL(candidate).hostname;
    } catch {
      throw new Error(`Invalid proxy-ep in Copilot token: ${match[1]}`);
    }
    if (!/\.githubcopilot\.com$/.test(hostname) && hostname !== 'githubcopilot.com') {
      throw new Error(`Untrusted Copilot proxy endpoint: ${hostname}`);
    }
    cachedBaseUrl = candidate;
  }

  return data.token;
}

export function getBaseUrl(): string {
  if (!cachedBaseUrl) {
    throw new Error('Copilot token not yet fetched. Call getCopilotToken() first.');
  }
  return cachedBaseUrl;
}
