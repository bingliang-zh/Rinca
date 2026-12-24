/**
 * Tiny i18n: import a JSON dictionary keyed by message id, each value is
 * `{ en, zh }`. `useT()` returns a `t(key, vars?)` function that interpolates
 * `{name}` placeholders. The current language is held in module state so all
 * components re-render together via the LangContext provider.
 */
import {
  createContext, useCallback, useContext, useMemo, useState,
  type ReactNode,
} from 'react';
import { languageStorageKey, preferredLanguage } from '@hub/shared';
import dict from './dict.json';

export type Lang = 'en' | 'zh';
export type Dict = Record<string, { en: string; zh: string }>;
const DICT = dict as Dict;

interface LangContextValue {
  lang: Lang;
  setLang: (l: Lang) => void;
  toggle: () => void;
}
const Ctx = createContext<LangContextValue | null>(null);

export function LangProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(preferredLanguage);

  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try { localStorage.setItem(languageStorageKey, l); } catch { /* ignore */ }
    document.documentElement.lang = l === 'zh' ? 'zh-CN' : 'en';
  }, []);

  const toggle = useCallback(() => setLang(lang === 'en' ? 'zh' : 'en'), [lang, setLang]);

  const value = useMemo(() => ({ lang, setLang, toggle }), [lang, setLang, toggle]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLang(): LangContextValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useLang must be used inside <LangProvider>');
  return v;
}

/**
 * Translate a key. If the key is missing, returns the key itself (visible
 * fallback so missing entries are obvious during development).
 */
export function useT() {
  const { lang } = useLang();
  return useCallback((key: string, vars?: Record<string, string | number>): string => {
    const entry = DICT[key];
    if (!entry) return key;
    let out = entry[lang] ?? entry.en ?? key;
    if (vars) {
      for (const [k, v] of Object.entries(vars)) {
        out = out.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v));
      }
    }
    return out;
  }, [lang]);
}
