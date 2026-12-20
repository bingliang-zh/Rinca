import { useAppearance } from '../theme';

/* The app owns light/dark (web/app/src/theme.ts writes the palette onto <html>
   as CSS vars). The workspace used to carry its own System/Light/Dark choice,
   which fought with the app toggle, so it now reads the app appearance. The
   scoped data-theme attribute lets the workspace palette follow it. */
import type { ReactNode } from 'react';
import styles from "./styles/theme.module.css";

export function ThemeProvider({ children }: { children: ReactNode }) {
  const { isDark } = useAppearance();
  return <div className={`${styles.root} ws`} data-theme={isDark ? 'dark' : 'light'}>{children}</div>;
}
