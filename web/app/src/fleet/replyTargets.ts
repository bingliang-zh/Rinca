import type { ReplyPulse } from '../ReplyAttention';

type Binding = { device: string; session: string };
export type WorkspaceBindings = ReadonlyMap<string, Binding>;
export type PaneBindings = ReadonlyMap<string, WorkspaceBindings>;
export type PaneReply = Binding & ReplyPulse;
export type Attention = ReadonlyMap<string, ReadonlyMap<string, PaneReply>>;

const matches = (binding: Binding | undefined, reply: Binding) =>
  binding?.device === reply.device && binding.session === reply.session;

export function replyTargets(bindings: PaneBindings, reply: Binding) {
  return [...bindings].flatMap(([workspace, panes]) =>
    [...panes].filter(([, pane]) => matches(pane, reply)).map(([pane]) => ({ workspace, pane })));
}

export function markReply(state: Attention, bindings: PaneBindings, reply: PaneReply): Attention {
  const targets = replyTargets(bindings, reply);
  if (!targets.length) return state;
  const next = new Map(state);
  for (const { workspace, pane } of targets) next.set(workspace, new Map(next.get(workspace)).set(pane, reply));
  return next;
}

export function reconcileReplies(state: Attention, workspace: string, bindings: WorkspaceBindings): Attention {
  const marked = state.get(workspace);
  if (!marked) return state;
  const remaining = new Map([...marked].filter(([pane, reply]) => matches(bindings.get(pane), reply)));
  if (remaining.size === marked.size) return state;
  const next = new Map(state);
  if (remaining.size) next.set(workspace, remaining); else next.delete(workspace);
  return next;
}

export function acknowledgeReply(state: Attention, workspace: string, pane?: string): Attention {
  const marked = state.get(workspace);
  if (!marked || (pane !== undefined && !marked.has(pane))) return state;
  const next = new Map(state);
  if (pane === undefined || marked.size === 1) next.delete(workspace);
  else {
    const remaining = new Map(marked);
    remaining.delete(pane);
    next.set(workspace, remaining);
  }
  return next;
}
