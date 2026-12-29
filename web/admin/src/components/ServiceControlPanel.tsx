import { useState } from 'react';
import { CircularProgress, IconButton, Popover } from '@mui/material';
import SettingsIcon from '@mui/icons-material/Settings';
import { KnobSwitch, preferredLanguage } from '@hub/shared';
import type { ManualPanel, PoolKind } from '../../../../server/src/hardwareControl';
import styles from './ServiceControlPanel.module.css';

export type { ManualPanel };
type Service = ManualPanel['rows'][number];
type Action = 'start' | 'stop';
type Language = ReturnType<typeof preferredLanguage>;
const poolNames = { ramMiB: 'RAM', vramMiB: 'VRAM', unifiedMiB: 'Unified' };
const poolName = (key: PoolKind, lang: Language) => key === 'unifiedMiB' && lang === 'zh' ? '统一内存' : poolNames[key];
const labels = {
  en: {
    running: 'Running', stopped: 'Stopped', starting: 'Starting…', stopping: 'Stopping…', unknown: 'Unknown',
    loading: 'Loading…', wait: 'Model is not ready yet. Please wait.', failed: 'Request failed',
    start: 'Start', stop: 'Stop', gear: 'Service controls', title: 'Services and memory budget',
    memory: 'MEMORY BUDGET', close: 'Close', stale: 'Status unavailable',
  },
  zh: {
    running: '运行中', stopped: '已停止', starting: '正在启动…', stopping: '正在停止…', unknown: '未知',
    loading: '加载中…', wait: '模型尚未就绪，请稍候。', failed: '请求失败',
    start: '启动', stop: '停止', gear: '服务控制', title: '服务与内存预算',
    memory: '内存预算', close: '关闭', stale: '状态不可用',
  },
};
const gib = (n: number) => `${(n / 1024).toFixed(1)} GiB`;

function serviceError(code: string | undefined, lang: Language) {
  if (lang === 'zh') {
    if (code === 'command_failed') return '命令执行失败';
    if (code === 'operation_timeout') return '操作超时';
  }
  return code?.replaceAll('_', ' ');
}

function budgetHint(row: Service, pools: ManualPanel['pools'], lang: Language) {
  const hints: string[] = [];
  let blocked = false;
  for (const key of Object.keys(poolNames) as PoolKind[]) {
    const need = row.memoryBudget[key];
    if (!need) continue;
    const pool = pools.find(p => p.kind === key);
    const free = pool?.free === undefined ? null : Math.max(0, pool.free - pool.headroom - pool.pending);
    const short = free === null || need > free;
    blocked ||= short;
    const deficit = short && free !== null && row.state === 'stopped' ? need - free : 0;
    hints.push(lang === 'zh'
      ? `${poolName(key, lang)} · 预算 ${gib(need)} · ${free === null ? '不可用' : `可用 ${gib(free)}`}${deficit ? ` · 缺少 ${deficit} MiB` : ''}`
      : `${poolNames[key]} · ${gib(need)} budget · ${free === null ? 'unavailable' : `${gib(free)} available`}${deficit ? ` · short ${deficit} MiB` : ''}`);
  }
  return { blocked, hint: hints.join('\n') || (lang === 'zh' ? '未指定内存预算' : 'No memory budget specified') };
}

function Pool({ pool, lang }: { pool: ManualPanel['pools'][number]; lang: Language }) {
  const { kind, free, total, headroom, pending } = pool;
  const used = total && free !== undefined ? Math.max(0, total - free) : null;
  return <div className={styles.budget} tabIndex={0} data-tooltip={lang === 'zh' ? `预留 ${gib(headroom)} · 待分配 ${gib(pending)}` : `${gib(headroom)} headroom · ${gib(pending)} pending`}>
    <div className={styles.headTop}><small>{poolName(kind, lang)}</small>
      <strong>{used !== null && total ? <>{gib(used)} <span>/ {gib(total)}</span></> : lang === 'zh' ? '不可用' : 'Unavailable'}</strong>
    </div>
    <div className={styles.budgetTrack}><div className={styles.budgetFill} style={{ width: `${used !== null && total ? used / total * 100 : 0}%` }} /></div>
  </div>;
}

export function ServiceControls({ panel, stale = false, onToggle, initiallyOpen = false }: {
  panel: ManualPanel; stale?: boolean; onToggle: (id: string, action: Action) => Promise<void>; initiallyOpen?: boolean;
}) {
  const lang = preferredLanguage();
  const text = labels[lang];
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(initiallyOpen);
  const [sending, setSending] = useState<Record<string, Action | undefined>>({});
  const [failed, setFailed] = useState<string | null>(null);
  async function toggle(id: string, action: Action) {
    setFailed(null);
    setSending(prev => ({ ...prev, [id]: action }));
    try { await onToggle(id, action); }
    catch { setFailed(id); }
    finally { setSending(prev => ({ ...prev, [id]: undefined })); }
  }
  return <>
    <IconButton size="small" color="inherit" aria-label={text.gear} aria-expanded={open} aria-haspopup="dialog"
      className={styles.gear} data-attention={stale || undefined} data-tooltip={text.title}
      ref={setAnchor} onClick={() => setOpen(true)}><SettingsIcon fontSize="small" /></IconButton>
    <Popover open={open && !!anchor} anchorEl={anchor} onClose={() => setOpen(false)} marginThreshold={12}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { className: styles.paper } }}>
      <div className={styles.panel} role="dialog" lang={lang} aria-label={text.title}>
        <header className={styles.head}>
          <div className={styles.headTop}><span>{text.memory}</span>
            <button type="button" className={styles.icon} onClick={() => setOpen(false)} aria-label={text.close}>✕</button>
          </div>
          {stale ? <span role="alert">{text.stale}</span> : panel.pools.map(pool => <Pool key={pool.kind} pool={pool} lang={lang} />)}
        </header>
        <ul className={styles.list}>
          {panel.rows.map(row => {
            const action = sending[row.id];
            const state = action ? (action === 'start' ? 'starting' : 'stopping') : row.state;
            const pending = state === 'starting' || state === 'stopping';
            const running = state === 'running' || state === 'starting';
            const { blocked, hint } = budgetHint(row, panel.pools, lang);
            const notReady = row.isLlm && row.error === 'model_not_ready';
            const error = failed === row.id ? text.failed : notReady ? undefined : serviceError(row.error, lang);
            const loading = !error && row.isLlm && (state === 'starting' || (state === 'running' && notReady));
            return <li key={row.id} className={styles.row} data-state={loading ? 'loading' : state} aria-busy={pending} tabIndex={0} data-tooltip={hint}>
              <div className={styles.rowName}><strong>{row.name}</strong>
                {row.backend && <small>{row.backend}</small>}
                {loading && <small role="status">{text.wait}</small>}
                {error && <small role="alert" className={styles.failedNote}>{error}</small>}
              </div>
              <span className={styles.rowState}>{pending
                ? <CircularProgress size={13} color="inherit" aria-label={`${text[state]} ${row.name}`} /> : loading ? text.loading : text[state]}</span>
              <KnobSwitch label={`${running ? text.stop : text.start} ${row.name}`} checked={running} size="compact" checkedSide="right"
                disabled={stale || !!action || state === 'stopping' || state === 'unknown' || (!running && blocked)}
                onToggle={next => void toggle(row.id, next ? 'start' : 'stop')}
                icon={<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="M4 8h8" stroke="currentColor" strokeWidth="1.5" /></svg>}
                checkedIcon={<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden><path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>} />
            </li>;
          })}
        </ul>
      </div>
    </Popover>
  </>;
}
