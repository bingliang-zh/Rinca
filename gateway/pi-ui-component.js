const { randomUUID } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');

const keys = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', Backspace: '\x7f',
  ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~', Delete: '\x1b[3~',
  F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS',
  F5: '\x1b[15~', F6: '\x1b[17~', F7: '\x1b[18~', F8: '\x1b[19~',
  F9: '\x1b[20~', F10: '\x1b[21~', F11: '\x1b[23~', F12: '\x1b[24~',
};
const plain = (text, limit) => stripVTControlCharacters(String(text).replace(/(?:\x1b[P_X^]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/g, ''))
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').slice(0, limit);

function keySequence(key) {
  if (Object.hasOwn(keys, key)) return keys[key];
  if (/^[\x20-\x7e]$/.test(key)) return key;
  if (/^Ctrl:[a-z]$/.test(key)) return String.fromCharCode(key.charCodeAt(5) - 96);
}

function choicesFor(component) {
  if (typeof component.onSelectCallback !== 'function' || typeof component.onCancelCallback !== 'function') return;
  if (Array.isArray(component.allProviders)) {
    return {
      title: component.mode === 'logout' ? 'Choose a provider to sign out of' : 'Choose a provider',
      items: component.allProviders.map(provider => ({
        label: `${provider.name} (${provider.authType})`,
        choose: () => component.onSelectCallback(provider.id, provider.authType),
      })),
    };
  }
  if (Array.isArray(component.options) && component.options.every(option => typeof option === 'string')) {
    return {
      title: component.baseTitle || 'Choose an option',
      items: component.options.map(option => ({ label: option, choose: () => component.onSelectCallback(option) })),
    };
  }
}

function modelSearch(component) {
  if (typeof component.getSearchInput !== 'function' || typeof component.filterModels !== 'function') return;
  const input = component.getSearchInput();
  if (typeof input?.getValue !== 'function' || typeof input.setValue !== 'function') return;
  return { input, canChangeScope: component.scopedModelItems?.length > 0 };
}

// Extensions keep their component and callbacks on the device. The browser
// only receives bounded text and a description of the available interaction.
function createComponentBridge(ui) {
  let active;
  const authLinks = new WeakMap();
  function showAuthLink(component, url, instructions) {
    authLinks.set(component, url);
    component.showInfo(instructions || 'Open the sign-in page to continue.');
  }
  function focused() {
    const component = ui.ui?.getFocusedComponent?.();
    if (!component || component === ui.editor || component === ui.defaultEditor ||
      typeof component.render !== 'function' || typeof component.handleInput !== 'function') return undefined;
    return component;
  }
  function snapshot() {
    const component = focused();
    if (!component) { active = undefined; return null; }
    if (active?.component !== component) active = { component, id: randomUUID(), ticket: randomUUID() };
    const options = choicesFor(component);
    const search = modelSearch(component);
    const labels = options?.items.slice(0, 200).map(item => plain(item.label, 180));
    const auth = component.constructor?.name === 'LoginDialogComponent';
    const secret = auth && typeof component.inputResolver === 'function';
    const url = auth ? component.deviceCodeAction?.info?.verificationUri ?? authLinks.get(component) : undefined;
    const signature = JSON.stringify([labels, secret]);
    if (active.signature !== signature) {
      active.ticket = randomUUID();
      active.signature = signature;
    }
    let lines = [];
    if (!options) {
      try { lines = component.render(100).slice(0, 200).map(line => plain(line, 160)); }
      catch { lines = ['Pi could not render this component.']; }
    }
    return {
      id: active.ticket,
      componentId: active.id,
      kind: 'component',
      title: plain(options?.title ?? (auth ? 'Pi authentication' : search ? 'Choose a model' : 'Pi interaction'), 240),
      ...(options ? { options: labels } : { lines }),
      ...(search ? { search: { query: plain(search.input.getValue(), 512), canChangeScope: search.canChangeScope } } : {}),
      ...(auth ? { auth: true, secret, ...(typeof url === 'string' && /^https?:\/\//i.test(url) ? { url } : {}) } : {}),
    };
  }
  async function respond(ticket, value) {
    const component = focused();
    if (!component || active?.component !== component || active.ticket !== ticket) return false;
    const options = choicesFor(component);
    if (options && value !== null) {
      if (typeof value !== 'string' || !/^choice:\d{1,3}$/.test(value)) return false;
      const choice = options.items[Number(value.slice(7))];
      const signature = JSON.stringify([options.items.slice(0, 200).map(item => plain(item.label, 180)), false]);
      if (!choice || Number(value.slice(7)) >= 200 || active.signature !== signature) return false;
      active.ticket = randomUUID();
      await choice.choose();
    } else if (value === null) {
      active.ticket = randomUUID();
      if (options) await component.onCancelCallback();
      else await component.handleInput(keys.Escape);
    } else if (typeof value === 'string' && value.startsWith('query:')) {
      const search = modelSearch(component);
      const query = value.slice(6);
      if (!search || /[\x00-\x1f\x7f-\x9f]/.test(query) || query.length > 512) return false;
      active.ticket = randomUUID();
      search.input.setValue(query);
      component.filterModels(query);
    } else if (typeof value === 'string' && value.startsWith('text:')) {
      const input = value.slice(5);
      if (/[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(input) || Buffer.byteLength(input) > 16384) return false;
      active.ticket = randomUUID();
      if (component.constructor?.name === 'LoginDialogComponent' && typeof component.inputResolver === 'function') {
        // Pi's native input echoes its submitted value. Resolve the same
        // promise without sending that value back to the browser.
        const resolve = component.inputResolver;
        component.inputResolver = undefined;
        component.inputRejecter = undefined;
        resolve(input);
      } else {
        await component.handleInput(`\x1b[200~${input}\x1b[201~`);
        if (focused() === component) await component.handleInput(keys.Enter);
      }
    } else {
      if (typeof value !== 'string' || !value.startsWith('key:')) return false;
      const key = value.slice(4);
      const data = keySequence(key);
      if (!data || component.constructor?.name === 'LoginDialogComponent') return false;
      active.ticket = randomUUID();
      await component.handleInput(data);
    }
    ui.ui?.requestRender?.();
    return true;
  }
  return { snapshot, respond, showAuthLink };
}

module.exports = { createComponentBridge };
