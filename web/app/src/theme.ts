/**
 * App-wide accent color cycler. Five presets; current selection persists in
 * localStorage. The hook applies CSS vars on <html> at mount + on change so
 * every component that uses var(--accent) re-themes instantly.
 *
 * Auto-derives:
 *   --accent-hi    = +12% lightness (hover state)
 *   --accent-soft  = darkened to ~10% lightness on dark themes (subtle bg fill)
 *   --on-accent    = black or white based on contrast
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

export type AppAppearance = 'light' | 'dark';

export const APPEARANCE_KEY = 'ai-proxy-hub.app.appearance';

const APPEARANCE_VARS: Record<AppAppearance, Record<string, string>> = {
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
    '--warning': '#c28b23',
    '--chat-user-message-bg': '#20262c',
    '--chat-user-message-fg': '#e6e6e6',
    '--chat-user-message-border': '#3a3a3a',
    '--chat-assistant-message-bg': '#111111',
    '--chat-assistant-message-fg': '#e6e6e6',
    '--chat-assistant-message-border': '#242424',
  },
  light: {
    '--bg': '#f4f6f8',
    '--panel': '#ffffff',
    '--panel-hi': '#edf1f4',
    '--border': '#d4dbe1',
    '--border-hi': '#aeb9c3',
    '--text': '#17212b',
    '--text-dim': '#3e4d59',
    '--muted': '#62717c',
    '--fg': '#17212b',
    '--muted-hi': '#3e4d59',
    '--error': '#c73535',
    '--danger': '#c73535',
    '--ok': '#287b3d',
    '--warning': '#9a6500',
    '--chat-user-message-bg': '#e7edf2',
    '--chat-user-message-fg': '#17212b',
    '--chat-user-message-border': '#bfcbd5',
    '--chat-assistant-message-bg': '#ffffff',
    '--chat-assistant-message-fg': '#17212b',
    '--chat-assistant-message-border': '#d4dbe1',
  },
};

function readStoredAppearance(): AppAppearance | null {
  try {
    const saved = localStorage.getItem(APPEARANCE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* ignore unavailable storage */ }
  return null;
}

export function loadAppearance(): AppAppearance {
  const stored = readStoredAppearance();
  if (stored) return stored;
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
  } catch { /* ignore unavailable system hint */ }
  return 'dark';
}

export function applyAppearance(appearance: AppAppearance): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.dataset.appAppearance = appearance;
  root.style.colorScheme = appearance;
  for (const [name, value] of Object.entries(APPEARANCE_VARS[appearance])) {
    root.style.setProperty(name, value);
  }
  // Single writer: wake every useAppearance reader so scoped wrappers (the
  // Fleet ThemeProvider's data-theme) re-render against the new palette.
  for (const notify of [...appearanceListeners]) notify();
}

function persistAppearance(appearance: AppAppearance): void {
  try { localStorage.setItem(APPEARANCE_KEY, appearance); } catch { /* ignore unavailable storage */ }
}

/* Appearance is one app-wide truth, not per-hook state: the topbar toggle in
   Layout, the Fleet ThemeProvider's scoped data-theme and Mermaid all read it,
   and a toggle from any of them must repaint all of them. With per-hook
   useState copies the Fleet wrapper kept a stale data-theme="light" after the
   topbar switched to dark, and [data-theme="light"] .ws kept painting the
   slash-command palette with light tokens on a dark app. The <html>
   data-app-appearance attribute IS the store; applyAppearance is the only
   writer and wakes every subscriber. */
const appearanceListeners = new Set<() => void>();

function subscribeAppearance(onStoreChange: () => void): () => void {
  appearanceListeners.add(onStoreChange);
  return () => { appearanceListeners.delete(onStoreChange); };
}

function snapshotAppearance(): AppAppearance {
  if (typeof document !== 'undefined') {
    const attr = document.documentElement.dataset.appAppearance;
    if (attr === 'light' || attr === 'dark') return attr;
  }
  return loadAppearance();
}

export function useAppearance() {
  const appearance = useSyncExternalStore(subscribeAppearance, snapshotAppearance, () => 'dark' as AppAppearance);

  useEffect(() => { applyAppearance(appearance); }, [appearance]);

  const setAppearance = useCallback((next: AppAppearance) => {
    persistAppearance(next);
    applyAppearance(next);
  }, []);
  const toggle = useCallback(() => {
    const next: AppAppearance = snapshotAppearance() === 'dark' ? 'light' : 'dark';
    persistAppearance(next);
    applyAppearance(next);
  }, []);

  return { appearance, isDark: appearance === 'dark', setAppearance, toggle };
}

// Apply the system/storage choice before the first React effect to avoid a
// dark-palette flash when the browser prefers light mode.
if (typeof document !== 'undefined') applyAppearance(loadAppearance());

export interface AccentPreset {
  id: string;
  /** Base accent (used as-is for --accent). The display label is supplied by
   *  the consumer via i18n (key: `theme.{id}`). */
  hex: string;
}

export const ACCENT_PRESETS: AccentPreset[] = [
  { id: 'pink',   hex: '#ec4b8a' },
  { id: 'lime',   hex: '#a6e22e' },
  { id: 'cyan',   hex: '#3ec3ed' },
  { id: 'amber',  hex: '#f5a623' },
  { id: 'violet', hex: '#b48ead' },
];

const STORAGE_KEY = 'ai-proxy-hub.app.accent';

function hexToRgb(hex: string): [number, number, number] {
  const m = hex.replace('#', '');
  const n = parseInt(m.length === 3 ? m.split('').map((c) => c + c).join('') : m, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}
function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}
function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = ((g - b) / d + (g < b ? 6 : 0)); break;
      case g: h = ((b - r) / d + 2); break;
      case b: h = ((r - g) / d + 4); break;
    }
    h *= 60;
  }
  return [h, s, l];
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h /= 360;
  if (s === 0) return [l * 255, l * 255, l * 255];
  const hue2rgb = (p: number, q: number, t: number): number => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1/6) return p + (q - p) * 6 * t;
    if (t < 1/2) return q;
    if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1/3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1/3) * 255];
}
/** WCAG relative luminance, used to pick black vs white text on the accent. */
function luminance(r: number, g: number, b: number): number {
  const f = (v: number) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function deriveVars(hex: string): Record<string, string> {
  const [r, g, b] = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(r, g, b);
  // Hover: a little lighter, but cap at 92% so it doesn't blow out to pure white.
  const hi = hslToRgb(h, s, Math.min(0.92, l + 0.10));
  // Soft: dark fill for subtle accent backgrounds (e.g. selected nav row).
  const soft = hslToRgb(h, Math.max(0.18, s * 0.5), 0.10);
  // On-accent: black for bright accents, white for dark ones.
  const onAccent = luminance(r, g, b) > 0.5 ? '#0a0a0a' : '#ffffff';
  return {
    '--accent': hex,
    '--accent-hi': rgbToHex(hi[0], hi[1], hi[2]),
    '--accent-soft': rgbToHex(soft[0], soft[1], soft[2]),
    '--on-accent': onAccent,
  };
}

function applyAccent(hex: string): void {
  const vars = deriveVars(hex);
  const root = document.documentElement;
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
}

/* Surfaces that render outside the app shell (the Fleet workspace inside a
   story or an embed) still need the saved accent: without it --accent falls
   back to the stylesheet's near-white default and every accent-driven outline
   goes pale. Read-only — the shell owns persistence. */
export function applySavedAccent(): void {
  applyAccent(loadInitial().hex);
}

function loadInitial(): AccentPreset {
  try {
    const id = localStorage.getItem(STORAGE_KEY);
    if (id) {
      const found = ACCENT_PRESETS.find((p) => p.id === id);
      if (found) return found;
    }
  } catch { /* ignore */ }
  return ACCENT_PRESETS[0];
}

export function useAccent() {
  const [preset, setPreset] = useState<AccentPreset>(() => loadInitial());

  // Apply once on mount. On change, persist + re-apply.
  useEffect(() => {
    applyAccent(preset.hex);
    try { localStorage.setItem(STORAGE_KEY, preset.id); } catch { /* ignore */ }
  }, [preset]);

  const cycle = useCallback(() => {
    setPreset((cur) => {
      const idx = ACCENT_PRESETS.findIndex((p) => p.id === cur.id);
      return ACCENT_PRESETS[(idx + 1) % ACCENT_PRESETS.length];
    });
  }, []);

  return { preset, cycle };
}
