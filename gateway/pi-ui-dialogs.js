const { randomUUID } = require('node:crypto');

// Owns standard Pi dialog promises; callers may transport snapshots without
// exposing callbacks or allowing a stale browser response to resolve twice.
function createDialogBroker(onChange = () => {}) {
  const queue = [];
  let revision = 0, closed = false;
  const snapshot = () => ({ revision, prompt: queue[0] ? { ...queue[0].prompt } : null });
  const changed = () => { revision++; onChange(snapshot()); };
  function detach(item) {
    clearTimeout(item.timer);
    item.signal?.removeEventListener('abort', item.cancel);
  }
  function finish(item, value) {
    const index = queue.indexOf(item);
    if (index < 0) return false;
    queue.splice(index, 1);
    detach(item);
    item.resolve(value);
    if (index === 0) changed();
    return true;
  }
  function open(prompt, options = {}, renderNative) {
    if (closed || options.signal?.aborted) return Promise.resolve(undefined);
    if (!['select', 'confirm', 'input', 'editor'].includes(prompt.kind) || typeof prompt.title !== 'string') throw Error('Invalid dialog');
    if (prompt.kind === 'select' && (!Array.isArray(prompt.options) || !prompt.options.every(value => typeof value === 'string'))) throw Error('Invalid dialog options');
    return new Promise(resolve => {
      const item = { prompt: { ...prompt, id: randomUUID() }, resolve, signal: options.signal, renderNative };
      item.cancel = () => finish(item, undefined);
      if (Number.isFinite(options.timeout) && options.timeout > 0) item.timer = setTimeout(item.cancel, options.timeout);
      item.signal?.addEventListener('abort', item.cancel, { once: true });
      queue.push(item);
      if (queue.length === 1) changed();
    });
  }
  function respond(id, value) {
    const item = queue[0];
    if (!item || item.prompt.id !== id) return false;
    if (value !== null) {
      if (item.prompt.kind === 'select' && !item.prompt.options.includes(value)) return false;
      if (item.prompt.kind === 'confirm' && typeof value !== 'boolean') return false;
      if (['input', 'editor'].includes(item.prompt.kind) && (typeof value !== 'string' || Buffer.byteLength(value) > 262144)) return false;
    }
    return finish(item, value === null ? undefined : value);
  }
  function close() {
    closed = true;
    while (queue.length) finish(queue[0], undefined);
  }
  async function handoff() {
    const items = queue.splice(0);
    if (!items.length) return;
    items.forEach(detach);
    changed();
    for (const item of items) {
      const value = !closed && !item.signal?.aborted
        ? await Promise.resolve().then(() => item.renderNative?.()).catch(() => undefined)
        : undefined;
      item.resolve(value);
    }
  }
  return { open, snapshot, respond, close, handoff };
}

// Pi 1.6 resolves these extension methods dynamically from its UI context.
// This adapter is experimental; custom components require a separate bridge.
function attachPiDialogs(ui, broker, enabled = () => true) {
  const names = ['showExtensionSelector', 'showExtensionConfirm', 'showExtensionInput', 'showExtensionEditor'];
  if (names.some(name => typeof ui[name] !== 'function')) return false;
  const previous = Object.fromEntries(names.map(name => [name, ui[name].bind(ui)]));
  function present(prompt, options, renderNative) {
    return enabled() ? broker.open(prompt, options, renderNative) : renderNative();
  }
  ui.showExtensionSelector = (title, options, settings) => present({ kind: 'select', title, options, description: settings?.description }, settings, () => previous.showExtensionSelector(title, options, settings));
  ui.showExtensionConfirm = async (title, message, settings) => (await present({ kind: 'confirm', title, message }, settings, () => previous.showExtensionConfirm(title, message, settings))) === true;
  ui.showExtensionInput = (title, placeholder, settings) => present({ kind: 'input', title, placeholder }, settings, () => previous.showExtensionInput(title, placeholder, settings));
  ui.showExtensionEditor = (title, prefill) => present({ kind: 'editor', title, prefill }, undefined, () => previous.showExtensionEditor(title, prefill));
  return true;
}
module.exports = { createDialogBroker, attachPiDialogs };
