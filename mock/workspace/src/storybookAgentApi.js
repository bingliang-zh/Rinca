const terminals = new Map();

// Storybook-only adapter; production keeps the unavailable gateway boundary.
export function agentApi(_token, runtimeId) {
  const headers = { 'content-type': 'application/json', ...(runtimeId ? { 'X-Runtime-Id': runtimeId } : {}) };
  const request = async (path, method = 'GET', body, signal) => {
    const response = await fetch(`/__mock/gateway${path}`, { method, headers, signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || `Request failed: ${response.status}`),
        { status: response.status, ...(data.code ? { code: data.code } : {}) });
    }
    return response.status === 204 ? undefined : response.json();
  };
  return {
    sessions: async () => (await request('/sessions')).sessions,
    session: id => request(`/sessions/${id}`),
    releaseReference: async () => {},
    create: (modelKey, thinkingLevel) => request('/sessions', 'POST', { modelKey, thinkingLevel }),
    send: (id, text, attachments, selection) => request(`/sessions/${id}/send`, 'POST', { text, attachments, selection }),
    commands: id => request(`/sessions/${id}/commands`),
    executeCommand: (id, text) => request(`/sessions/${id}/commands`, 'POST', { text }),
    control: (id, action, note) => request(`/sessions/${id}/control`, 'POST', { action, note }),
    autoRename: (id, enabled) => request(`/sessions/${id}/auto-rename`, 'PUT', { enabled }),
    remove: id => request(`/sessions/${id}`, 'DELETE'),
    kanbanMove: (id, column, before) => request('/kanban', 'POST', { session: id, column, before }),
    artifact: (id, signal) => request(`/artifacts/${encodeURIComponent(id)}`, 'GET', undefined, signal),
    settings: () => request('/settings'), saveSettings: value => request('/settings', 'PUT', value),
    upload: (name, mimeType, data) => request('/attachments', 'POST', { name, mimeType, data }),
    blob: async (path, signal) => {
      const response = await fetch(path, { headers, signal });
      if (!response.ok) throw new Error(`Request failed: ${response.status}`);
      return response.blob();
    },
    sessionImage: async (session, image, signal) => {
      const response = await fetch(`/__mock/gateway/sessions/${encodeURIComponent(session)}/images/${encodeURIComponent(image)}`, { headers, signal });
      if (!response.ok) throw new Error(`Request failed: ${response.status}`);
      return response.blob();
    },
    enableUi: async () => {},
    respondUi: (id, promptId, value) => request(`/sessions/${id}/ui`, 'POST', { promptId, value }),
    watchTerminal: (id, _resume, onOutput, onEnd, onReady) => {
      const controller = new AbortController(), key = JSON.stringify([runtimeId, id]);
      let cursor = 0;
      const publish = data => {
        if (!controller.signal.aborted) onOutput({ type: 'terminal', stream: id, cursor: ++cursor, data, reset: true }, () => {});
      };
      terminals.set(key, publish);
      request(`/sessions/${id}/terminal`, 'GET', undefined, controller.signal).then(({ data }) => {
        if (!controller.signal.aborted) {
          onReady();
          publish(data);
          onOutput({ type: 'terminal', stream: id, cursor, data: '', reset: false, replayComplete: true }, () => {});
        }
      }).catch(() => { if (!controller.signal.aborted) onEnd({ status: 503, code: 'device_unavailable' }); });
      return () => { controller.abort(); if (terminals.get(key) === publish) terminals.delete(key); };
    },
    terminalResize: async () => {},
    terminalInput: async (id, text, signal) => {
      const { data } = await request(`/sessions/${id}/terminal`, 'POST', { text }, signal);
      if (!signal?.aborted) terminals.get(JSON.stringify([runtimeId, id]))?.(data);
    },
    watchSession: (id, onRevision, onEnd, onUi, onReady) => {
      const controller = new AbortController();
      // Like the fleet realtime client: a dropped stream ends visibly, then
      // the watcher retries until the caller unsubscribes, so the pane walks
      // the same live → disconnected → connecting → live states.
      const loop = async () => {
        let first = true;
        while (!controller.signal.aborted) {
          if (!first) { onEnd?.(); await new Promise(resolve => setTimeout(resolve, 500)); }
          first = false;
          if (controller.signal.aborted) return;
          try {
            const response = await fetch(`/__mock/gateway/sessions/${id}/events`, { headers, signal: controller.signal });
            if (!response.ok || !response.body) throw new Error('Session events unavailable');
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            if (!controller.signal.aborted) onReady?.();
            let buffer = '';
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              buffer += value;
              const frames = buffer.split('\n\n'); buffer = frames.pop();
              for (const frame of frames) {
                const data = frame.split('\n').find(line => line.startsWith('data: '));
                if (data) {
                  const event = JSON.parse(data.slice(6));
                  if (event.ui) onUi?.(event.ui);
                  onRevision(event.revision);
                }
              }
            }
          } catch { /* Aborted or disconnected; the loop reports and retries. */ }
        }
      };
      void loop();
      return () => controller.abort();
    },
  };
}
export function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
}
