import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import { playReplySound, useReplySoundActivation } from '../replySound';
import { fleetRealtime } from './realtime';
import { acknowledgeReply, markReply, reconcileReplies, replyTargets, type Attention, type PaneReply, type WorkspaceBindings } from './replyTargets';

export const PaneReplyContext = createContext<{
  replies?: ReadonlyMap<string, PaneReply>;
  acknowledge: (pane: string) => void;
}>({ acknowledge: () => {} });

export function useFleetReplies(token: string) {
  const bindings = useRef(new Map<string, WorkspaceBindings>());
  const [attention, setAttention] = useState<Attention>(new Map());
  useReplySoundActivation();
  useEffect(() => {
    const seen = new Set<string>();
    return fleetRealtime(token).watchNotice({ kind: 'replies' }, {
      ready: () => {}, end: () => {},
      event: value => {
        const event = value as { type?: string; device?: string; session?: string; completionId?: string } | null;
        if (event?.type !== 'reply.completed' || !event.device || !event.session || !event.completionId) return;
        const id = JSON.stringify([event.device, event.completionId]);
        if (seen.has(id)) return;
        seen.add(id);
        if (seen.size > 256) seen.delete(seen.values().next().value!);
        const snapshot = new Map(bindings.current);
        const reply = { id, at: Date.now(), device: event.device, session: event.session };
        if (!replyTargets(snapshot, reply).length) return;
        setAttention(state => markReply(state, snapshot, reply));
        playReplySound();
      },
    });
  }, [token]);
  const register = useCallback((workspace: string, panes: WorkspaceBindings) => {
    bindings.current.set(workspace, panes);
    setAttention(state => reconcileReplies(state, workspace, panes));
  }, []);
  const acknowledge = useCallback((workspace: string, pane?: string) => {
    setAttention(state => acknowledgeReply(state, workspace, pane));
  }, []);
  const retain = useCallback((workspaces: ReadonlySet<string>) => {
    for (const id of bindings.current.keys()) {
      if (!workspaces.has(id)) { bindings.current.delete(id); acknowledge(id); }
    }
  }, [acknowledge]);
  return { attention, register, acknowledge, retain };
}
