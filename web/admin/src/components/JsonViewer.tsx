import styles from './JsonViewer.module.css';
import type { ReactNode } from 'react';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function token(value: unknown): ReactNode {
  if (value === null) return <span className={styles.nullValue}>null</span>;
  if (typeof value === 'string') return <span className={styles.string}>{JSON.stringify(value)}</span>;
  if (typeof value === 'number') return <span className={styles.number}>{String(value)}</span>;
  if (typeof value === 'boolean') return <span className={styles.boolean}>{String(value)}</span>;
  return <span className={styles.nullValue}>undefined</span>;
}

function nodeLabel(label: string | number | undefined): ReactNode {
  if (label === undefined) return null;
  return <span className={styles.key}>{typeof label === 'number' ? label : JSON.stringify(label)}<span className={styles.colon}>: </span></span>;
}

function JsonNode({ label, value, depth }: { label?: string | number; value: unknown; depth: number }): ReactNode {
  if (!isObject(value) || value instanceof Date) {
    return <div className={styles.leaf}>{nodeLabel(label)}{token(value)}</div>;
  }

  const entries = Array.isArray(value)
    ? value.map((item, index) => [index, item] as const)
    : Object.entries(value);
  const opening = Array.isArray(value) ? '[' : '{';
  const closing = Array.isArray(value) ? ']' : '}';

  return (
    <details className={styles.node} open={depth < 2}>
      <summary>{nodeLabel(label)}<span className={styles.bracket}>{opening}</span><span className={styles.count}>{entries.length} {entries.length === 1 ? 'item' : 'items'}</span></summary>
      <div className={styles.children}>
        {entries.map(([key, child]) => (
          <JsonNode key={String(key)} label={Array.isArray(value) ? key as number : key as string} value={child} depth={depth + 1} />
        ))}
      </div>
      <div className={styles.closing}>{closing}</div>
    </details>
  );
}

export function JsonViewer({ value }: { value: unknown }) {
  return <div className={styles.viewer}><JsonNode value={value} depth={0} /></div>;
}
