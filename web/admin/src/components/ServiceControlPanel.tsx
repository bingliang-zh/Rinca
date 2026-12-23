import { CircularProgress, IconButton } from '@mui/material';
import SettingsIcon from '@mui/icons-material/Settings';
import { KnobSwitch } from '@hub/shared';
import styles from './ServiceControlPanel.module.css';

/** One managed service/model on a host, as reported by its control script. */
export type ServiceControlRow = {
  id: string;
  label: string;
  /** Backend/engine badge, e.g. basalt, breeze-tts, docker. */
  backend: string;
  state: 'running' | 'stopped' | 'starting' | 'stopping' | 'failed';
  /** VRAM the service declares it needs, MiB; null when it never touches the GPU. */
  gpuMiB: number | null;
  /** Why a start is refused even though the budget says it fits. */
  blocked?: string | null;
  /** Suggest which running service would free enough VRAM, by id. */
  yieldTo?: string | null;
};

const STATE_LABEL: Record<ServiceControlRow['state'], string> = {
  running: 'Running', stopped: 'Stopped', starting: 'Starting…', stopping: 'Stopping…', failed: 'Failed',
};

function gib(mib: number): string {
  return `${(mib / 1024).toFixed(1)} GiB`;
}

export function ServiceControlPanel({ rows, gpuTotalMiB, onToggle, onClose }: {
  rows: ServiceControlRow[];
  /** Total VRAM; the free figure is derived from running GPU services. */
  gpuTotalMiB: number;
  onToggle: (id: string, next: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const usedMiB = rows.reduce((sum, row) => sum + (row.state === 'running' || row.state === 'starting' ? row.gpuMiB ?? 0 : 0), 0);
  const freeMiB = gpuTotalMiB - usedMiB;
  const usedPercent = gpuTotalMiB === 0 ? 0 : Math.min(100, (usedMiB / gpuTotalMiB) * 100);
  return <div className={styles.panel} role="dialog" aria-label="Services and GPU budget">
    <header className={styles.head}>
      <div className={styles.headTop}>
        <div className={styles.budget} tabIndex={0} data-tooltip={`${gib(usedMiB)} reserved by running services · ${gib(freeMiB)} free`}>
          <small>GPU BUDGET</small>
          <strong>{gib(usedMiB)} <span>/ {gib(gpuTotalMiB)}</span></strong>
        </div>
        <button type="button" className={styles.icon} onClick={onClose} aria-label="Close">✕</button>
      </div>
      <div className={styles.budgetTrack} role="img" aria-label={`GPU budget ${Math.round(usedPercent)} percent used`}><div className={styles.budgetFill} style={{ width: `${usedPercent}%` }} /></div>
    </header>
    <ul className={styles.list}>
      {rows.map((row) => {
        const pending = row.state === 'starting' || row.state === 'stopping';
        const running = row.state === 'running' || row.state === 'starting';
        // A start is disabled when the ledger says the VRAM is not there, or
        // the row reports its own blocker; stopping is always allowed.
        const startDisabled = (row.gpuMiB !== null && !running && row.gpuMiB > freeMiB) || Boolean(row.blocked);
        const yieldRow = row.yieldTo ? rows.find((r) => r.id === row.yieldTo) : null;
        const tip = row.gpuMiB === null
          ? 'No GPU memory needed'
          : `${gib(row.gpuMiB)} needed · ${gib(freeMiB)} free${startDisabled && !running
            ? yieldRow ? ` — stop ${yieldRow.label} to free ${gib(yieldRow.gpuMiB ?? 0)}` : ' — not enough free VRAM'
            : ''}${row.blocked ? ` · ${row.blocked}` : ''}`;
        return <li key={row.id} className={styles.row} data-state={row.state} tabIndex={0} data-tooltip={tip}>
          <div className={styles.rowName}>
            <strong>{row.label}</strong>
            <small>{row.backend}</small>
          </div>
          <span className={styles.rowState}>{pending
            ? <CircularProgress size={13} aria-label={`${STATE_LABEL[row.state]} ${row.label}`} />
            : STATE_LABEL[row.state]}{row.state === 'failed' && <small className={styles.failedNote}>exit 1 · logs</small>}</span>
          <KnobSwitch className={styles.rowKnob} label={`${running ? 'Stop' : 'Start'} ${row.label}`} checked={running}
            disabled={pending || (!running && startDisabled)} checkedSide="right"
            onToggle={(next) => void onToggle(row.id, next)}
            icon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 8h8" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>}
            checkedIcon={<svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>} />
        </li>;
      })}
    </ul>
  </div>;
}

/** The ⚙ opener that replaces the old header mode switch. */
export function ServiceSettingsButton({ onClick, attention = false }: { onClick: (anchor: HTMLElement) => void; attention?: boolean }) {
  return <IconButton size="small" color="inherit" className={styles.gear} data-attention={attention || undefined}
    data-tooltip={attention ? 'Services · attention needed' : 'Services and GPU budget'}
    aria-label="Service controls" onClick={(event) => onClick(event.currentTarget)}>
    <SettingsIcon fontSize="small" />
  </IconButton>;
}
