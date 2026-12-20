import { useCallback } from 'react';
import { stepPane } from './tree';
import type { PaneContext, PaneNode } from './types';

/** Navigation belongs to the leaf in the persisted workspace tree. */
export default function usePaneHistory(node: PaneNode, updatePane: PaneContext['updatePane']) {
  const step = useCallback((direction: 'back' | 'forward') => {
    updatePane(node.id, current => current.type === 'split' ? current : stepPane(current, direction));
  }, [node.id, updatePane]);
  return { back: () => step('back'), forward: () => step('forward'),
    canBack: !!node.history?.past.length, canForward: !!node.history?.future.length };
}
