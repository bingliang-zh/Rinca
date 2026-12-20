import { useEffect, useState } from 'react';
import styles from './CodeHighlight.module.css';

const escapeHtml = (value: string) => value
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** Highlights a fenced code block without loading the highlighter until text arrives. */
export default function CodeHighlight({ code, language, terminal = false }: {
  code: string;
  language?: string;
  terminal?: boolean;
}) {
  const [html, setHtml] = useState(() => escapeHtml(code));
  useEffect(() => {
    let live = true;
    setHtml(escapeHtml(code));
    if (!code.trim()) return;
    void (async () => {
      try {
        const { default: hljs } = await import('highlight.js/lib/common');
        if (!live) return;
        const normalized = (language ?? '').trim().toLowerCase();
        const result = normalized && hljs.getLanguage(normalized)
          ? hljs.highlight(code, { language: normalized, ignoreIllegals: true })
          : hljs.highlightAuto(code);
        if (live) setHtml(result.value);
      } catch {
        // The escaped source remains the reliable fallback.
      }
    })();
    return () => { live = false; };
  }, [code, language]);
  return <code className={`${styles.code} ${terminal ? styles.terminal : ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}
