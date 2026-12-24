export const languageStorageKey = 'ai-proxy-hub.app.lang';

/** Use the same saved preference and browser fallback in both SPAs. */
export function preferredLanguage(): 'en' | 'zh' {
  try {
    const lang = localStorage.getItem(languageStorageKey);
    if (lang === 'en' || lang === 'zh') return lang;
  } catch { /* Storage may be unavailable. */ }
  return typeof navigator !== 'undefined' && /^zh/i.test(navigator.language) ? 'zh' : 'en';
}
