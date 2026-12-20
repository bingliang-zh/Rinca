import { useSyncExternalStore } from 'react';

/* The draft typed into a pane's composer, kept outside React state.

   The draft used to live in the pane component itself, so every keystroke
   re-rendered the whole pane — including a transcript that does not depend on
   it at all. A long session therefore slowed typing down in proportion to its
   message count. The store inverts that: only the composer subscribes, so a
   keystroke re-renders the composer alone, while the pane keeps plain calls to
   set the draft (a confirmed send clearing it, a lost session resetting it)
   without subscribing to what is typed. */
export type DraftStore = {
  get(): string;
  set(value: string): void;
  /** Clear only an unchanged draft: text typed after the send went out must survive it. */
  clearIf(value: string): void;
  subscribe(notify: () => void): () => void;
};

export function createDraftStore(initial = ''): DraftStore {
  let value = initial;
  const listeners = new Set<() => void>();
  const set = (next: string) => {
    if (next === value) return;
    value = next;
    for (const notify of listeners) notify();
  };
  return {
    get: () => value,
    set,
    clearIf: text => { if (value === text) set(''); },
    subscribe: notify => {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
}

/** The draft text, re-rendering only the component that reads it. */
export function useDraft(draft: DraftStore): string {
  return useSyncExternalStore(draft.subscribe, draft.get, draft.get);
}
