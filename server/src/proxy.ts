import * as https from 'https';
import * as http from 'http';
import { getCopilotToken, getBaseUrl } from './token';
import { configureUpstreamRequest } from './upstream';

export function copilotHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Editor-Version': 'vscode/1.104.1',
    'Editor-Plugin-Version': 'copilot-chat/0.26.7',
    'User-Agent': 'GitHubCopilotChat/0.26.7',
    'Copilot-Integration-Id': 'vscode-chat',
  };
}

export async function callCopilot(endpoint: string, body: any, extraHeaders: Record<string, string> = {}): Promise<http.IncomingMessage> {
  const token = await getCopilotToken();
  const baseUrl = getBaseUrl();
  const url = `${baseUrl}${endpoint}`;
  return makeRequest(url, { ...copilotHeaders(token), ...extraHeaders }, JSON.stringify(body));
}

function makeRequest(url: string, headers: Record<string, string>, body: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers },
      },
      resolve,
    );
    configureUpstreamRequest(req);
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
