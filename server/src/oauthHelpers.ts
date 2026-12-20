import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readUpstreamFetchBody } from './upstream';

export function oauthUserAgent(): string {
  return `ai-proxy-hub/${process.env.APP_VERSION?.trim() || 'dev'}`;
}

export async function parseOAuthJsonResponse(response: Response, maxBytes = 1 * 1024 * 1024): Promise<any> {
  const text = (await readUpstreamFetchBody(response, maxBytes)).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return { error: text.slice(0, 300) };
  }
}

export function writeSecureJsonFile(target: string, value: unknown): void {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = `${target}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, target);
}
