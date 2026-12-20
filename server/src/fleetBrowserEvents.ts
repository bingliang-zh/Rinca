export type FleetNotice = { kind: 'workspaces' | 'devices' | 'replies' }
  | { kind: 'layout'; workspace: string }
  | { kind: 'sessions'; device: string };

type NoticeEvent = { type: 'changed' }
  | { type: 'reply.completed'; device: string; session: string; completionId: string };
type Listener = (event: NoticeEvent) => void;
const listeners = new Map<string, Set<Listener>>();
function key(owner: string, topic: FleetNotice): string {
  return JSON.stringify([owner, topic.kind, 'workspace' in topic ? topic.workspace : 'device' in topic ? topic.device : '']);
}

export function watchFleetNotice(owner: string, topic: FleetNotice, listener: Listener): () => void {
  const id = key(owner, topic), group = listeners.get(id) ?? new Set();
  group.add(listener);
  listeners.set(id, group);
  return () => {
    group.delete(listener);
    if (!group.size && listeners.get(id) === group) listeners.delete(id);
  };
}

export function notifyFleetNotice(owner: string, topic: FleetNotice, event: NoticeEvent = { type: 'changed' }): void {
  for (const listener of listeners.get(key(owner, topic)) ?? []) listener(event);
}
