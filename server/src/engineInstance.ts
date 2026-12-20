import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTailnetIpv4 } from './tailnet';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const linkPrefix = '/__engine_link/';

function instanceId(): string {
  const data = path.resolve(process.env.AI_PROXY_HUB_DATA_DIR || path.join(__dirname, '..', 'data'));
  const file = process.env.HUB_ENGINE_INSTANCE_ID_FILE || path.join(data, 'hub-engine-daemon', 'hub-instance-id');
  const read = () => {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 100) throw new Error('invalid_engine_instance_identity');
    const id = fs.readFileSync(file, 'utf8').trim();
    if (!UUID.test(id)) throw new Error('invalid_engine_instance_identity');
    return id;
  };
  try { return read(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(path.dirname(file), '.engine-instance-'));
  try {
    const staged = path.join(dir, 'id');
    fs.writeFileSync(staged, `${randomUUID()}\n`, { mode: 0o600, flag: 'wx', flush: true });
    try { fs.linkSync(staged, file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const parent = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return read();
}

/** The Hub's stable instance identity, independent of the local link: every
 * auth-on admission is bound to it whether or not a Hub bridge exists. */
export function hubInstanceIdentity(): string {
  return instanceId();
}

/** The local bridge and Hub must share an isolated network namespace. */
export function engineInstanceConfig(): { hubId: string; port: number } | null {
  const raw = process.env.HUB_ENGINE_LINK_PORT;
  if (!raw) return null;
  const port = Number(raw);
  if (!/^\d{1,5}$/.test(raw) || port < 1024 || port > 65535) throw new Error('invalid_engine_link_port');
  return { hubId: instanceId(), port };
}

/** No direct URL is returned for a managed pairing if its bridge is absent. */
export function engineLinkOrigin(hubId: string, tailnetOrigin: string): string {
  const config = engineInstanceConfig();
  const match = /^http:\/\/([0-9.]+):8192$/.exec(tailnetOrigin);
  if (!config || config.hubId !== hubId || !match || !isTailnetIpv4(match[1])) throw new Error('engine_link_unavailable');
  return `http://127.0.0.1:${config.port}${linkPrefix}${hubId}/${match[1]}`;
}

export function isEngineLinkUrl(raw: string): boolean {
  const url = new URL(raw);
  return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname.startsWith(linkPrefix);
}
