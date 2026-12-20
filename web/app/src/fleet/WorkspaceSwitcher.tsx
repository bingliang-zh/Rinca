import { useRef, useState } from 'react';
import { useT } from '../i18n/i18n';
import controlStyles from './styles/theme.module.css';
import styles from './styles/workspaces.module.css';
import { ReplyBadge, type ReplyPulse } from '../ReplyAttention';

export type WorkspaceInfo = { id: string; name: string };
type Props = {
  items: WorkspaceInfo[]; current: string;
  onSelect: (id: string) => void; onDuplicate: () => void;
  onRename: (name: string) => void; onDelete: (anchor: HTMLButtonElement) => void; onCreate: () => void;
  onReorder: (source: string, target: string, after: boolean) => void;
  replies?: ReadonlyMap<string, ReplyPulse>;
  onDismissReply?: (id: string) => void;
};

/* Chrome-style tab strip: one box per workspace, the selected box carries the
   duplicate and close icons in that order at its right edge, and its label
   edits in place the way the device name does — same slot, same height. */
export default function WorkspaceSwitcher({ items, current, onSelect, onDuplicate, onRename, onDelete, onCreate, onReorder, replies, onDismissReply }: Props) {
  const t = useT(), [editing, setEditing] = useState(false), [name, setName] = useState('');
  const [preview, setPreview] = useState<{ source: string; target: string; after: boolean } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const selected = items.find(item => item.id === current);
  const commit = (focus = false) => {
    setEditing(false);
    if (name.trim() && name.trim() !== selected?.name) onRename(name.trim());
    if (focus) requestAnimationFrame(() => field.current?.focus());
  };
  const tab = (item: WorkspaceInfo, active: boolean) => {
    const select = () => { if (active) { setName(item.name); setEditing(true); } else onSelect(item.id); };
    const after = (event: React.DragEvent<HTMLElement>) => {
      const box = event.currentTarget.getBoundingClientRect();
      return event.clientX > box.left + box.width / 2;
    };
    const dragProps = {
      draggable: !editing,
      onDragStart: (event: React.DragEvent<HTMLElement>) => {
        setDragId(item.id);
        event.dataTransfer.setData('text/workspace-id', item.id);
        event.dataTransfer.effectAllowed = 'move';
      },
      onDragOver: (event: React.DragEvent<HTMLElement>) => {
        const source = dragId;
        if (!source || source === item.id || editing) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        const next = { source, target: item.id, after: after(event) };
        setPreview(old => old?.source === next.source && old.target === next.target && old.after === next.after ? old : next);
      },
      onDragLeave: (event: React.DragEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setPreview(old => old?.target === item.id ? null : old);
        }
      },
      onDrop: (event: React.DragEvent<HTMLElement>) => {
        const source = dragId ?? event.dataTransfer.getData('text/workspace-id');
        event.preventDefault();
        setPreview(null); setDragId(null);
        if (source && source !== item.id) onReorder(source, item.id, after(event));
      },
      onDragEnd: () => { setDragId(null); setPreview(null); },
    };
    const className = [
      styles.tab,
      active && styles.active,
      dragId === item.id && styles.dragging,
      preview?.target === item.id && (preview.after ? styles.dropAfter : styles.dropBefore),
    ].filter(Boolean).join(' ');
    const reply = replies?.get(item.id);
    return <span className={className} key={item.id} data-workspace-tab={item.id} {...dragProps}>
      {reply && onDismissReply && <ReplyBadge pulse={reply} label={t('fleet.dismiss_reply', { name: item.name })} onDismiss={() => onDismissReply(item.id)} />}
      {active && editing
        ? <input ref={field} autoFocus className={[controlStyles.controlField, styles.inPlace].filter(Boolean).join(' ')}
          aria-label={t('fleet.workspace_name')} maxLength={160} value={name}
          onFocus={event => event.currentTarget.select()} onChange={event => setName(event.target.value)} onBlur={() => commit()}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); commit(true); }
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setEditing(false); }
          }} />
        : <button type="button" className={styles.label} data-tooltip={item.name} onClick={select}>{item.name}</button>}
      {active && <>
        <button type="button" className={styles.close} aria-label={t('fleet.workspace_duplicate')}
          onClick={onDuplicate}><svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2" width="9" height="9" rx="1" /><path d="M5 14h9V5" /></svg></button>
        <button type="button" className={styles.close} aria-label={t('fleet.workspace_delete')}
          onClick={event => onDelete(event.currentTarget)}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg></button>
      </>}
    </span>;
  };
  return <div className={styles.bar} data-workspace-bar onDragOver={event => { if (dragId) event.preventDefault(); }}>
    {items.map(item => tab(item, item.id === current))}
    <button type="button" className={`${styles.tab} ${styles.newTab}`} aria-label={t('fleet.workspace_create')}
      onClick={onCreate}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg></button>
  </div>;
}
