import { useEffect, useMemo, useState } from 'react';
import styles from './MermaidBlock.module.css';
import { useAppearance } from './theme';

/** Renders a Mermaid diagram and falls back to its source when the graph is invalid. */
export default function MermaidBlock({ code }: { code: string }) {
  const { isDark } = useAppearance();
  const [svg, setSvg] = useState('');
  const [error, setError] = useState('');
  const id = useMemo(() => `mermaid-${Math.random().toString(36).slice(2)}`, []);

  useEffect(() => {
    let live = true;
    setError('');
    void (async () => {
      try {
        const { default: mermaid } = await import('mermaid');
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: isDark ? 'dark' : 'default' });
        const { svg: rendered } = await mermaid.render(id, code);
        if (live) setSvg(rendered);
      } catch (cause) {
        if (live) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => { live = false; };
  }, [code, id, isDark]);

  if (error) return <pre className={styles.fallback}><code>{error}\n{code}</code></pre>;
  return <div className={styles.diagram} data-mermaid-rendered="true" dangerouslySetInnerHTML={{ __html: svg }} />;
}
