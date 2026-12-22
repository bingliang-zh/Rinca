const topicKey = topic => topic.kind === 'layout' ? `workspaces/${topic.workspace}`
  : topic.kind === 'sessions' ? `sessions/${topic.device}` : topic.kind;

/** Browser-only Fleet transport. App sockets stay in memory; Vite HMR is untouched. */
export function createStoryFleetTransport(onEndSessionsChange) {
  let available = true;
  const sockets = new Set();

  class StoryFleetSocket {
    readyState = 0;
    bufferedAmount = 0;
    protocol = 'fleet.v1';
    topics = new Map();

    constructor() {
      sockets.add(this);
      queueMicrotask(() => {
        if (this.readyState !== 0) return;
        if (!available) { this.close(); return; }
        this.readyState = 1;
        this.heartbeat = setInterval(() => this.deliver({ type: 'heartbeat' }), 25_000);
        this.onopen?.();
      });
    }

    deliver(frame) {
      queueMicrotask(() => {
        if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(frame) });
      });
    }

    send(raw) {
      const { type, id, topic } = JSON.parse(raw);
      if (type === 'subscribe') {
        this.topics.set(id, topicKey(topic));
        this.deliver({ type: 'ready', id });
        // A dropped device link: the Hub answers the subscribe, then ends it,
        // so the pane sits in its reconnecting state like against a real Hub.
        if (topic?.kind === 'session' && endSessions)
        this.deliver({ type: 'end', id, status: 503, code: 'device_unavailable' });
      }
      else if (type === 'unsubscribe') this.topics.delete(id);
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3; sockets.delete(this); clearInterval(this.heartbeat);
      queueMicrotask(() => this.onclose?.());
    }
  }

  const setAvailable = value => { available = value; if (!available) for (const socket of sockets) socket.close(); };
  let endSessions = false;
  const setEndSessions = value => {
    endSessions = value;
    // While the hub ends session streams, its snapshot reads fail too: a
    // pane cannot reach the device it is reconnecting to.
    if (onEndSessionsChange) onEndSessionsChange(value);
    if (value) for (const socket of sockets) for (const [id, key] of socket.topics)
      if (key === 'session') socket.deliver({ type: 'end', id, status: 503, code: 'device_unavailable' });
  };
  return {
    ticket: () => available ? { ticket: 'A'.repeat(43) } : null,
    endSessions: () => endSessions,
    wrapWebSocket: Native => new Proxy(Native, { construct(target, args, newTarget) {
      if (new URL(args[0], window.location.href).pathname === '/api/fleet/browser/connect') return new StoryFleetSocket();
      return Reflect.construct(target, args, newTarget);
    } }),
    notify: (key, event = { type: 'changed' }) => { for (const socket of sockets) for (const [id, subscribed] of socket.topics)
      if (subscribed === key) socket.deliver({ type: 'event', id, event }); },
    setAvailable,
    setEndSessions,
    dispose: () => setAvailable(false),
  };
}
