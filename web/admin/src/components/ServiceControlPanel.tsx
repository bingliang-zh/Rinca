import { useState } from 'react';
import { CircularProgress, IconButton, Popover } from '@mui/material';
import SettingsIcon from '@mui/icons-material/Settings';
import { KnobSwitch } from '@hub/shared';
import type { ManualPanel, PoolKind } from '../../../../server/src/hardwareControl';
import styles from './ServiceControlPanel.module.css';

export type { ManualPanel };
type Service = ManualPanel['rows'][number];
type Action = 'start' | 'stop';
const poolNames = { ramMiB: 'RAM', vramMiB: 'VRAM', unifiedMiB: 'Unified' };
const states = { running: 'Running', stopped: 'Stopped', starting: 'Starting…', stopping: 'Stopping…', unknown: 'Unknown' };
const gib = (n: number) => `${(n / 1024).toFixed(1)} GiB`;

function budgetHint(row: Service, pools: ManualPanel['pools']) {
  const hints: string[] = [];
  let blocked = false;
  for (const key of Object.keys(poolNames) as PoolKind[]) {
    const need = row.memoryBudget[key];
    if (!need) continue;
    const pool = pools.find(p => p.kind === key);
    const free = pool?.free === undefined ? null : Math.max(0, pool.free - pool.headroom - pool.pending);
    const short = free === null || need > free;
    blocked ||= short;
    hints.push(`${poolNames[key]} · ${gib(need)} budget · ${free === null ? 'unavailable' : `${gib(free)} available`}`
      + (short && free !== null && row.state === 'stopped' ? ` · short ${need - free} MiB` : ''));
  }
  return { blocked, hint: hints.join('\n') || 'No memory budget specified' };
}

function Pool({ pool }: { pool: ManualPanel['pools'][number] }) {
  const { kind, free, total, headroom, pending } = pool;
  const used = total && free !== undefined ? Math.max(0, total - free) : null;
  return <div className={styles.budget} tabIndex={0} data-tooltip={`${gib(headroom)} headroom · ${gib(pending)} pending`}>
    <div className={styles.headTop}><small>{poolNames[kind]}</small>
      <strong>{used !== null && total ? <>{gib(used)} <span>/ {gib(total)}</span></> : 'Unavailable'}</strong>
    </div>
    <div className={styles.budgetTrack}><div className={styles.budgetFill} style={{ width: `${used !== null && total ? used / total * 100 : 0}%` }} /></div>
  </div>;
}

export function ServiceControls({ panel, stale = false, onToggle, initiallyOpen = false }: {
  panel: ManualPanel; stale?: boolean; onToggle: (id: string, action: Action) => Promise<void>; initiallyOpen?: boolean;
}) {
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
    <IconButton size="small" color="inherit" aria-label="Service controls" aria-expanded={open} aria-haspopup="dialog"
      className={styles.gear} data-attention={stale || undefined} data-tooltip="Services and memory budget"
      ref={setAnchor} onClick={() => setOpen(true)}><SettingsIcon fontSize="small" /></IconButton>
    <Popover open={open && !!anchor} anchorEl={anchor} onClose={() => setOpen(false)} marginThreshold={12}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }} transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { className: styles.paper } }}>
      <div className={styles.panel} role="dialog" aria-label="Services and memory budget">
        <header className={styles.head}>
          <div className={styles.headTop}><span>MEMORY BUDGET</span>
            <button type="button" className={styles.icon} onClick={() => setOpen(false)} aria-label="Close">✕</button>
          </div>
          {stale ? <span role="alert">Status unavailable</span> : panel.pools.map(pool => <Pool key={pool.kind} pool={pool} />)}
        </header>
        <ul className={styles.list}>
          {panel.rows.map(row => {
            const action = sending[row.id];
            const state = action ? (action === 'start' ? 'starting' : 'stopping') : row.state;
            const pending = state === 'starting' || state === 'stopping';
            const running = state === 'running' || state === 'starting';
            const { blocked, hint } = budgetHint(row, panel.pools);
            const error = failed === row.id ? 'Request failed' : row.error?.replaceAll('_', ' ');
            return <li key={row.id} className={styles.row} data-state={state} aria-busy={pending} tabIndex={0} data-tooltip={hint}>
              <div className={styles.rowName}><strong>{row.name}</strong>
                {row.backend && <small>{row.backend}</small>}
                {error && <small role="alert" className={styles.failedNote}>{error}</small>}
              </div>
              <span className={styles.rowState}>{pending
                ? <CircularProgress size={13} color="inherit" aria-label={`${states[state]} ${row.name}`} /> : states[state]}</span>
              <KnobSwitch label={`${running ? 'Stop' : 'Start'} ${row.name}`} checked={running} size="compact" checkedSide="right"
                disabled={stale || pending || state === 'unknown' || (!running && blocked)}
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
