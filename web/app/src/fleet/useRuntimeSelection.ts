import { useCallback, useState } from 'react';
import { historyCacheScope } from '../historyCacheScope';

const read = (key: string): string => {
  try {
    const value = localStorage.getItem(key) ?? '';
    return value === 'managed' || /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value) ? value : '';
  } catch { return ''; }
};
// Restore synchronously so an existing pane never queries the wrong runtime.
export default function useRuntimeSelection(token: string): [string, (value: string) => void] {
  const key = `ai-proxy-hub.workspace.runtime.${historyCacheScope(token ?? '')}`;
  const [selection, setSelection] = useState(() => ({ key, value: read(key) }));
  const value = selection.key === key ? selection.value : read(key);
  const select = useCallback((value: string) => {
    try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key); } catch { /* Session-only selection still works. */ }
    setSelection({ key, value });
  }, [key]);
  return [value, select];
}
