import { expect, waitFor } from 'storybook/test';
import { useRef, useState } from 'react';
import { LangProvider } from '../../../web/app/src/i18n/i18n';
import WorkspaceSwitcher, { type WorkspaceInfo } from '../../../web/app/src/fleet/WorkspaceSwitcher.tsx';
import { WorkspaceEmpty } from '../../../web/app/src/fleet/WorkspaceEmpty';
import { DoubleConfirmDialog } from '../../../web/shared/src/components/DoubleConfirmDialog';
import WorkspacePreview from './WorkspacePreview.tsx';
import { all, click, fill, keyboard, one, settle, captureInRunner } from './acceptance';

/* One linked state drives every strip action: selection, rename, duplication,
   creation, anchored deletion, the explicit empty state and first creation. */
const args = { width: 760, height: 520, sessionCount: 4, deviceCount: 2 };

const TYPHOON_NAMES = ['Damrey', 'Haikui', 'Kirogi', 'Kai-tak', 'Yun-yeung', 'Koinu', 'Bolaven', 'Sanba', 'Jelawat',
  'Ewiniar', 'Maliksi', 'Gaemi', 'Prapiroon', 'Son-tinh', 'Ampil', 'Wukong', 'Jongdari', 'Shanshan'];
const nextName = (items: WorkspaceInfo[]) => TYPHOON_NAMES.find(name => !items.some(item => item.name === name))
  ?? `Typhoon ${items.length + 1}`;

function Workspace({ initial }: { initial: string }) {
  const [items, setItems] = useState<WorkspaceInfo[]>([{ id: 'ws-yagi', name: 'Yagi' }, { id: 'ws-maria', name: 'Maria' }]);
  const [active, setActive] = useState(initial);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const itemsRef = useRef(items); itemsRef.current = items;
  const activeRef = useRef(active); activeRef.current = active;
  const create = (id: string) => {
    setItems(list => [...list, { id, name: nextName(list) }]);
    setActive(id);
  };
  const bar = <LangProvider><WorkspaceSwitcher items={items} current={active}
    onSelect={setActive}
    onDuplicate={() => create(`copy:${active}:${items.length + 1}`)}
    onCreate={() => create(`blank:${items.length + 1}`)}
    onRename={name => setItems(list => list.map(item => item.id === active ? { ...item, name } : item))}
    onReorder={() => {}} onDelete={setAnchor} /></LangProvider>;

  return <LangProvider>
    {items.length ? <WorkspacePreview {...args} workspaceId={active} bar={bar} />
      : <div className="ws" data-workspace-story style={{ width: args.width, height: args.height, maxWidth: '100%', margin: 16 }}>
        <WorkspaceEmpty onCreate={() => create('blank:1')} />
      </div>}
    <DoubleConfirmDialog anchor={anchor} title="Delete workspace" destructive
      confirmLabel="Delete" onConfirm={() => {
        setAnchor(null);
        const current = activeRef.current;
        const index = itemsRef.current.findIndex(item => item.id === current);
        const next = itemsRef.current.filter(item => item.id !== current);
        setItems(next);
        setActive(next[Math.min(index, next.length - 1)]?.id ?? '');
      }} onClose={() => { setAnchor(null); }}>
      Sessions and devices are kept.
    </DoubleConfirmDialog>
  </LangProvider>;
}

export default {
  title: 'App/Fleet/Workspace',
  render: ({ initial, variant }: { initial: string; variant: string }) =>
    <Workspace key={variant} initial={initial} />,
};

const tab = (canvas: HTMLElement, id: string) => one<HTMLElement>(`[data-workspace-tab="${id}"]`, canvas);
const removeCurrent = async (canvas: HTMLElement, id: string) => {
  await click(one<HTMLButtonElement>('[aria-label="Delete workspace"]', canvas));
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
  await click(one<HTMLButtonElement>('[role="dialog"] button'));
  await waitFor(() => expect(canvas.querySelector(`[data-workspace-tab="${id}"]`)).toBeNull());
};

export const SwitchWorkspace = {
  args: { initial: 'ws-maria', variant: 'switch' }, tags: ['test'],
  play: async ({ canvasElement: canvas }: { canvasElement: HTMLElement }) => {
    await waitFor(() => expect(one<HTMLElement>('[data-pane-id="maria-kanban"]').offsetParent).toBeTruthy());
    await click(tab(canvas, 'ws-yagi').querySelector('button')!);
    await waitFor(() => expect(tab(canvas, 'ws-yagi').className).toContain('active'));
    await waitFor(() => expect(one<HTMLElement>('[data-pane-id="yagi-devices"]').offsetParent).toBeTruthy());
    await captureInRunner('[data-workspace-story]', 'workspace-switched');
  },
};

export const RenameWorkspace = {
  args: { initial: 'ws-yagi', variant: 'rename' }, tags: ['test'],
  play: async ({ canvasElement: canvas }: { canvasElement: HTMLElement }) => {
    await waitFor(() => expect(tab(canvas, 'ws-yagi').className).toContain('active'));
    await click(tab(canvas, 'ws-yagi').querySelector('button')!);
    await waitFor(() => expect(canvas.querySelector<HTMLInputElement>('input')?.value).toBe('Yagi'));
    await captureInRunner('[data-workspace-story]', 'workspace-renaming');
    const before = one<HTMLElement>('[data-workspace-bar]').getBoundingClientRect().height;
    await fill(one<HTMLInputElement>('input', canvas), 'Nari');
    await keyboard('{Enter}');
    await settle();
    await expect(tab(canvas, 'ws-yagi')).toHaveTextContent('Nari');
    await expect(one<HTMLElement>('[data-workspace-bar]').getBoundingClientRect().height).toBe(before);
    await captureInRunner('[data-workspace-story]', 'workspace-renamed');
  },
};

export const DuplicateAndCreateWorkspace = {
  args: { initial: 'ws-yagi', variant: 'create' }, tags: ['test'],
  play: async ({ canvasElement: canvas }: { canvasElement: HTMLElement }) => {
    await click(one<HTMLButtonElement>('[aria-label="Duplicate"]', canvas));
    await waitFor(() => expect(tab(canvas, 'copy:ws-yagi:3').className).toContain('active'));
    await waitFor(() => expect(one<HTMLElement>('[data-pane-id="yagi-devices"]').offsetParent).toBeTruthy());
    await captureInRunner('[data-workspace-story]', 'workspace-duplicated');
    await click(one<HTMLButtonElement>('[aria-label="New"]', canvas));
    await waitFor(() => expect(tab(canvas, 'blank:4').className).toContain('active'));
    await waitFor(() => expect(all('[data-pane]', canvas)).toHaveLength(1));
    await captureInRunner('[data-workspace-story]', 'workspace-created');
  },
};

export const DeleteAndRecreateLastWorkspace = {
  args: { initial: 'ws-maria', variant: 'delete' }, tags: ['test'],
  play: async ({ canvasElement: canvas }: { canvasElement: HTMLElement }) => {
    await removeCurrent(canvas, 'ws-maria');
    await waitFor(() => expect(tab(canvas, 'ws-yagi').className).toContain('active'));
    await removeCurrent(canvas, 'ws-yagi');
    await waitFor(() => expect(canvas.querySelector('[data-workspace-empty]')).toBeTruthy());
    await captureInRunner('[data-workspace-story]', 'workspace-empty');
    await click(one<HTMLButtonElement>('[data-workspace-empty] button', canvas));
    await waitFor(() => expect(tab(canvas, 'blank:1').className).toContain('active'));
    await waitFor(() => expect(all('[data-pane]', canvas)).toHaveLength(1));
    await captureInRunner('[data-workspace-story]', 'workspace-first');
  },
};
