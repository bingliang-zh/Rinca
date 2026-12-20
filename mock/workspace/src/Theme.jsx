import { createContext, useContext, useEffect, useState } from 'react';

const ThemeContext = createContext(null);
const storedTheme = () => {
  try { const value = localStorage.getItem('workspace-theme'); return ['light', 'dark'].includes(value) ? value : 'system'; }
  catch { return 'system'; }
};
export function ThemeProvider({ children, initialTheme, scoped = false }) {
  const [theme, setTheme] = useState(() => initialTheme ?? storedTheme());
  const [system, setSystem] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)');
    const update = () => setSystem(query.matches ? 'dark' : 'light');
    update(); query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  useEffect(() => {
    if (scoped) return;
    document.documentElement.dataset.theme = theme === 'system' ? system : theme;
    try { localStorage.setItem('workspace-theme', theme); } catch { /* Storage is optional for UI preferences. */ }
  }, [theme, system, scoped]);
  const resolved = theme === 'system' ? system : theme;
  return <ThemeContext.Provider value={{ theme, setTheme, resolved }}>
    {scoped ? <div data-theme={resolved}>{children}</div> : children}
  </ThemeContext.Provider>;
}
export const useTheme = () => useContext(ThemeContext);
export function ThemeSelect() {
  const { theme, setTheme } = useTheme();
  return <select aria-label="Color theme" value={theme} onChange={e => setTheme(e.target.value)}>
    <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
  </select>;
}
