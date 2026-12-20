import styles from '../manual.module.css';
import { useId, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { useT } from '../i18n/i18n';

export interface CodeTab {
  readonly id: string;
  readonly label: string;
  readonly code: string;
}

interface CopyBlockProps {
  code?: string;
  tabs?: readonly CodeTab[];
  activeTabId?: string;
  onTabChange?: (id: string) => void;
  /** Accessible name of the tablist, required by the ARIA tabs pattern when
   *  several tabbed blocks share the same tab labels. */
  tablistLabel?: string;
}

const ARROW_KEYS = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'] as const;

export function CopyBlock({ code = '', tabs, activeTabId, onTabChange, tablistLabel }: CopyBlockProps) {
  const t = useT();
  const blockId = useId();
  const [copied, setCopied] = useState(false);
  const [uncontrolledTabId, setUncontrolledTabId] = useState<string | undefined>(tabs?.[0]?.id);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const activeId = activeTabId ?? uncontrolledTabId;
  const activeTab = tabs?.find((tab) => tab.id === activeId);
  const displayCode = activeTab ? activeTab.code : code;
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore
    }
  };
  const selectTab = (id: string, focus = false) => {
    setUncontrolledTabId(id);
    onTabChange?.(id);
    if (focus) tabRefs.current.get(id)?.focus();
  };
  const onTablistKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!tabs || tabs.length === 0 || !ARROW_KEYS.includes(event.key as (typeof ARROW_KEYS)[number])) return;
    const currentIndex = tabs.findIndex((tab) => tab.id === activeId);
    if (currentIndex === -1) return;
    event.preventDefault();
    let nextIndex = currentIndex;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        nextIndex = (currentIndex + 1) % tabs.length;
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = tabs.length - 1;
    }
    const nextId = tabs[nextIndex].id;
    if (nextId !== activeId) selectTab(nextId, true);
  };
  const tabId = (id: string) => `${blockId}-tab-${id}`;
  const panelId = `${blockId}-panel`;
  return (
    <div className={tabs ? `${styles['manual-code']} has-tabs` : styles['manual-code']}>
      {tabs && (
        <div className="manual-code-tabs" role="tablist" aria-label={tablistLabel} onKeyDown={onTablistKeyDown}>
          {tabs.map((tab) => {
            const isActive = tab.id === activeId;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={tabId(tab.id)}
                aria-selected={isActive}
                aria-controls={panelId}
                tabIndex={isActive ? 0 : -1}
                ref={(el) => {
                  if (el) tabRefs.current.set(tab.id, el);
                  else tabRefs.current.delete(tab.id);
                }}
                className={isActive ? 'manual-code-tab is-active' : 'manual-code-tab'}
                onClick={() => selectTab(tab.id)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      )}
      <button className={styles['manual-code-copy']} onClick={onCopy}>
        {copied ? t('manual.copied') : t('manual.copy')}
      </button>
      {tabs && activeTab ? (
        <pre role="tabpanel" id={panelId} aria-labelledby={tabId(activeTab.id)}>
          <code>{displayCode}</code>
        </pre>
      ) : (
        <pre>
          <code>{displayCode}</code>
        </pre>
      )}
    </div>
  );
}
