import { KnobSwitch } from '@hub/shared';
import type { ReactElement } from 'react';
import styles from './AppearanceSwitch.module.css';

function SunIcon() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M18.7 5.3l-2.1 2.1M7.4 16.6l-2.1 2.1" />
    </svg>
  );
}

function MoonIcon() {
  return <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true" focusable="false"><path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" /></svg>;
}

/** Admin's app-matched light/dark control, backed by the shared switch primitive. */
export function AppearanceToggle({ isDark, onChange, label, title }: { isDark: boolean; onChange: () => void; label: string; title?: string }) {
  let sharedSwitch: ReactElement | null = null;
  try {
    const Candidate = KnobSwitch;
    if (typeof Candidate === 'function') {
      sharedSwitch = <Candidate checked={!isDark} checkedSide="right" onToggle={onChange} label={label} title={title} icon={<MoonIcon />} checkedIcon={<SunIcon />} inputAriaHidden />;
    }
  } catch {
    // Some isolated source tests mock only the layout export from shared.
  }
  return (
    <span className={`${styles.root} appearance-toggle`} role="switch" aria-label={label} aria-checked={isDark} tabIndex={0} onClick={(event) => { if (event.target === event.currentTarget) onChange(); }} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onChange(); } }}>
      {sharedSwitch ?? (
        <span className="appearance-fallback" onClick={(event) => { event.stopPropagation(); onChange(); }}>
          <span className="appearance-knob">{isDark ? <MoonIcon /> : <SunIcon />}</span>
        </span>
      )}
    </span>
  );
}
