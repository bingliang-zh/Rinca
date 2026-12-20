export const DEVICES = ['riko', 'spark', 'hub-docker'];
export const SESSIONS = [
  { id: 's1', device: 'riko', title: 'Refactor harness gateway auth', status: 'running', tags: ['fav', 'infra'], model: 'qwen3.8-flash-next', at: '2m' },
  { id: 's2', device: 'riko', title: 'Fix SearXNG proxy route', status: 'blocked', tags: [], model: 'gpt-6.1-sol', at: '14m' },
  { id: 's3', device: 'spark', title: 'Migrate sessions store to DB', status: 'running', tags: ['infra'], model: 'DeepSeek-V4-Pro', at: '1h' },
  { id: 's4', device: 'hub-docker', title: 'Write spec 63', status: 'completed', tags: [], model: 'gpt-6.1-terra', at: '3h' },
  { id: 's5', device: 'riko', title: 'One-click setup script', status: 'completed', tags: ['fav'], model: 'GLM-5.3-Flash-EXL3', at: '1d' },
  { id: 's6', device: 'spark', title: 'Kanban dashboard', status: 'idle', tags: [], model: 'qwen3.8-flash-next', at: '2d' },
  { id: 's7', device: 'hub-docker', title: 'frp STCP hardening', status: 'failed', tags: [], model: 'grok-4.7', at: '2d' },
];
export const byId = Object.fromEntries(SESSIONS.map(s => [s.id, s]));
const META = Object.fromEntries(SESSIONS.map(s => [s.id, { title: s.title, device: s.device }]));
// A pane can hold an unsaved draft session, which has no metadata row.
export const metaFor = session => META[session] ?? { title: 'New session', device: 'riko' };
export const COLUMN = { idle: 'todo', stopped: 'todo', running: 'progress', paused: 'progress', blocked: 'progress', limited: 'progress', completed: 'done', failed: 'done' };
export const TITLES = { todo: 'Todo', progress: 'In Progress', done: 'Done' };
export const COMMANDS = [
  { cmd: '/model', desc: 'Switch model' }, { cmd: '/think', desc: 'Thinking level' },
  { cmd: '/device', desc: 'Switch device' }, { cmd: '/new', desc: 'New session' },
  { cmd: '/compact', desc: 'Compact context' }, { cmd: '/status', desc: 'pi rpc get_state' },
  { cmd: '/export', desc: 'Export session' },
];
export const RICH_REPLY = `Done. The gateway now registers itself with the hub at startup.

## What changed
- \`POST /__mock/gateway/runtime/register\` — API-key authenticated
- \`agent.runtime.manage\` capability gate (off by default)
- heartbeat every 60s

## Flow
\`\`\`mermaid
sequenceDiagram
  participant D as Device
  participant H as Hub
  D->>H: POST /runtime/register (api key)
  H-->>D: { ok: true }
  loop every 60s
    D->>H: POST /runtime/heartbeat
  end
\`\`\`

| field | value |
| --- | --- |
| token | hashed, ≥32 bytes |
| url | http(s), no credentials |

\`\`\`bash
curl -H "Authorization: Bearer $KEY" $HUB/__mock/gateway/runtime/register
\`\`\``;

export const VIEWS = {
  kanban: { label: 'Kanban' },
  settings: { label: 'Settings' },
  sessions: { label: 'Sessions' },
  rich: { label: 'Chat · Rich' },
  tui: { label: 'Chat · TUI' },
};
export const isChat = v => v === 'rich' || v === 'tui';
export const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
