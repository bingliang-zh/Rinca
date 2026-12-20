import { useCallback, useEffect, useState } from 'react';

export type AdminAppearance = 'light' | 'dark';

export const APPEARANCE_KEY = 'ai-proxy-hub.admin.appearance';

const APPEARANCE_VARS: Record<AdminAppearance, Record<string, string>> = {
  dark: {
    '--bg': '#0c0c0c',
    '--panel': '#111111',
    '--panel-hi': '#161616',
    '--border': '#242424',
    '--border-hi': '#3a3a3a',
    '--text': '#e6e6e6',
    '--text-dim': '#b5b5b5',
    '--muted': '#6a6a6a',
    '--fg': '#e6e6e6',
    '--muted-hi': '#b5b5b5',
    '--error': '#ff5a5a',
    '--danger': '#ff5a5a',
    '--ok': '#5fbf6a',
    '--warning': '#d6a33a',
    '--warn': '#d6a33a',
    '--accent-soft': '#3a1426',
  },
  light: {
    '--bg': '#f7f2f5',
    '--panel': '#ffffff',
    '--panel-hi': '#f1e8ed',
    '--border': '#dbcbd3',
    '--border-hi': '#bba5b0',
    '--text': '#2b1e26',
    '--text-dim': '#5d4b55',
    '--muted': '#786a71',
    '--fg': '#2b1e26',
    '--muted-hi': '#5d4b55',
    '--error': '#c73535',
    '--danger': '#c73535',
    '--ok': '#287b3d',
    '--warning': '#996200',
    '--warn': '#996200',
    '--accent-soft': '#f5dce8',
  },
};

function readStoredAppearance(): AdminAppearance | null {
  try {
    const saved = localStorage.getItem(APPEARANCE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* ignore unavailable storage */ }
  return null;
}

export function loadAppearance(): AdminAppearance {
  const stored = readStoredAppearance();
  if (stored) return stored;
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
  } catch { /* ignore unavailable system hint */ }
  return 'dark';
}

export function applyAppearance(appearance: AdminAppearance): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.adminAppearance = appearance;
  root.style.colorScheme = appearance;
  for (const [name, value] of Object.entries(APPEARANCE_VARS[appearance])) {
    root.style.setProperty(name, value);
  }
}

function persistAppearance(appearance: AdminAppearance): void {
  try { localStorage.setItem(APPEARANCE_KEY, appearance); } catch { /* ignore unavailable storage */ }
}

export function useAppearance() {
  const [appearance, setAppearanceState] = useState<AdminAppearance>(() => loadAppearance());

  useEffect(() => { applyAppearance(appearance); }, [appearance]);

  const setAppearance = useCallback((next: AdminAppearance) => {
    setAppearanceState(next);
    persistAppearance(next);
  }, []);
  const toggle = useCallback(() => {
    setAppearanceState((current) => {
      const next = current === 'dark' ? 'light' : 'dark';
      persistAppearance(next);
      return next;
    });
  }, []);

  return { appearance, isDark: appearance === 'dark', setAppearance, toggle };
}

// Apply the stored/system choice before the first React effect to avoid a
// dark-palette flash when the browser prefers light mode.
if (typeof document !== 'undefined') applyAppearance(loadAppearance());
