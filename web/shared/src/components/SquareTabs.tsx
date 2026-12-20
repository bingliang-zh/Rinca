import type { KeyboardEvent } from 'react';
import styles from './SquareTabs.module.css';

/**
 * Shared square band tab bar (DESIGN §9): the `Square*` family's tab
 * convention, framework-agnostic — one component for both SPAs. A
 * bottom-bordered band of flat mono uppercase tabs; the active tab carries
 * the 2px accent indicator on the band's bottom edge.
 *
 * Styling lives entirely in `styles.module.css` (`.square-tabs` / `.tab`) — this
 * component owns structure + ARIA only: `tablist`/`tab` roles, the
 * selected state (`aria-selected` + `data-active`), a roving `tabindex`,
 * and arrow/Home/End selection like MUI Tabs.
 *
 * Placement (DESIGN §9): render as a direct child of `.content` — a
 * sibling of `PageBody` in a fragment return — never inside it
 * (the double gutter breaks app parity).
 */

export interface SquareTab {
  value: string;
  label: string;
}

export interface SquareTabsProps {
  /** Stable id prefix for the tab ids (`{idPrefix}-tab-{value}`). */
  idPrefix: string;
  tabs: SquareTab[];
  /** Active tab value. */
  value: string;
  onChange: (value: string) => void;
  /** aria-label for the tablist. */
  ariaLabel: string;
  /** Extra page-local class (e.g. `.llm-catalog-tabs`). */
  className?: string;
}

export function SquareTabs({ idPrefix, tabs, value, onChange, ariaLabel, className }: SquareTabsProps) {
  const select = (v: string) => onChange(v);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tabs.findIndex((t) => t.value === value);
    if (at < 0) return;
    let next: number | null = null;
    if (e.key === 'ArrowRight') next = (at + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (at - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    if (next === null) return;
    e.preventDefault();
    const v = tabs[next].value;
    select(v);
    requestAnimationFrame(() => document.getElementById(`${idPrefix}-tab-${v}`)?.focus());
  };

  return (
    <div
      className={`${styles.squareTabs} square-tabs${className ? ` ${className}` : ''}`}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
    >
      {tabs.map((t) => {
        const active = t.value === value;
        return (
          <button
            key={t.value}
            type="button"
            role="tab"
            id={`${idPrefix}-tab-${t.value}`}
            className={`${styles.tab} tab`}
            aria-selected={active}
            data-active={active ? 'true' : 'false'}
            tabIndex={active ? 0 : -1}
            onClick={() => select(t.value)}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}
