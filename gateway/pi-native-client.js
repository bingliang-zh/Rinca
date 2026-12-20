const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const pty = require('node-pty');

class NativePiClient {
  constructor(options) {
    this.options = options; this.pending = new Map(); this.listeners = []; this.chunks = []; this.waiters = new Set(); this.bytes = 0; this.cursor = 0; this.nextId = 0;
    this.terminalStream = crypto.randomUUID(); this.terminalListeners = new Set();
  }
  async start() {
    const token = crypto.randomBytes(32).toString('hex');
    this.server = net.createServer();
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    const options = { cwd: this.options.cwd, sessionFile: this.options.sessionFile, port: this.server.address().port, token };
    let failStartup; let timer;
    const ready = new Promise((resolve, reject) => {
      failStartup = error => { clearTimeout(timer); reject(error); };
      timer = setTimeout(() => failStartup(Error('Pi startup timed out')), 30000);
      this.server.on('connection', socket => {
        const lines = readline.createInterface({ input: socket }); let authorized = false;
        lines.on('line', line => {
          let message; try { message = JSON.parse(line); } catch { socket.destroy(); return; }
          if (!authorized) {
            if (message.token !== token || this.socket) { socket.destroy(); return; }
            authorized = true; this.socket = socket; return;
          }
          if (message.ready) { clearTimeout(timer); resolve(); return; }
          if (message.event) { for (const listener of this.listeners) listener(message.event); return; }
          const call = this.pending.get(message.id);
          if (call) { this.pending.delete(message.id); clearTimeout(call.timer); message.error ? call.reject(Error(message.error)) : call.resolve(message.result); }
        });
      });
      this.server.once('error', failStartup);
    });
    try {
      this.terminal = pty.spawn(process.execPath, [path.join(__dirname, 'pi-native-worker.mjs')], {
        cwd: this.options.cwd, cols: 100, rows: 30, name: 'xterm-256color',
        env: { ...process.env, HUB_PI_WORKER_OPTIONS: Buffer.from(JSON.stringify(options)).toString('base64url') },
      });
    } catch (error) { clearTimeout(timer); this.server.close(); throw error; }
    this.terminal.onData(data => this.appendTerminal(data));
    this.exit = new Promise(resolve => this.terminal.onExit(() => {
      this.exited = true;
      failStartup(Error('Pi exited'));
      for (const wake of this.waiters) wake();
      for (const listener of this.terminalListeners) listener();
      for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(Error('Pi exited')); }
      this.pending.clear();
      this.socket?.destroy(); this.server.close(); resolve();
    }));
    try { await ready; } catch (error) { await this.stop(); throw error; }
  }
  request(op, params = {}) {
    if (!this.socket || this.socket.destroyed) return Promise.reject(Error('Pi unavailable'));
    const id = String(++this.nextId);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(Error('Pi timed out')); }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(`${JSON.stringify({ id, op, ...params })}\n`);
    });
  }
  getState() { return this.request('state'); }
  getMessages(params = {}) { return this.request('messages', params); }
  getImage(session, image, offset) { return this.request('image', { session, image, offset }); }
  getCommands() { return this.request('commands'); }
  getAvailableModels() { return this.request('models'); }
  setModel(provider, model) { return this.request('setModel', { provider, model }); }
  enableUi() { return this.request('ui_enable'); }
  async activateTerminal() { if (!this.exited) await this.request('ui_native'); }
  abortSession(session) { return this.request('abort', { session }); }
  respondUi(dialogId, value) { return this.request('ui_response', { dialogId, value }); }
  prompt(message) { if (message.startsWith('/')) { this.terminal.write(`${message}\r`); return Promise.resolve('handled'); } return this.request('prompt', { message }); }
  onEvent(listener) { this.listeners.push(listener); }
  onTerminal(listener) { this.terminalListeners.add(listener); return () => this.terminalListeners.delete(listener); }
  getStderr() { return ''; }
  appendTerminal(data) {
    for (const part of data.match(/[\s\S]{1,8192}/gu) || []) {
      const bytes = Buffer.byteLength(part); this.chunks.push({ cursor: ++this.cursor, data: part, bytes }); this.bytes += bytes;
    }
    while (this.bytes > 1024 * 1024 && this.chunks.length > 1) this.bytes -= this.chunks.shift().bytes;
    for (const wake of this.waiters) wake();
    for (const listener of this.terminalListeners) listener();
  }
  waitTerminal(cursor, wait) {
    const page = this.readTerminal(cursor);
    if (page.data || page.reset || page.exited || !wait) return Promise.resolve(page);
    return new Promise(resolve => {
      const wake = () => { clearTimeout(timer); this.waiters.delete(wake); resolve(this.readTerminal(cursor)); };
      const timer = setTimeout(wake, wait);
      this.waiters.add(wake);
    });
  }
  readTerminal(cursor) {
    const earliest = this.chunks[0]?.cursor ?? this.cursor + 1;
    const reset = cursor < earliest - 1 || cursor > this.cursor;
    const selected = []; let bytes = 0;
    for (const chunk of this.chunks) {
      if (chunk.cursor <= (reset ? earliest - 1 : cursor)) continue;
      if (bytes + chunk.bytes > 64 * 1024 && selected.length) break;
      selected.push(chunk); bytes += chunk.bytes;
    }
    const next = selected.at(-1)?.cursor ?? this.cursor;
    return { reset, data: selected.map(chunk => chunk.data).join(''), cursor: next, ...(this.exited && next === this.cursor ? { exited: true } : {}) };
  }
  writeTerminal(data) { if (!this.exited) this.terminal.write(data); }
  resizeTerminal(cols, rows) { if (!this.exited) this.terminal.resize(cols, rows); }
  async stopAndWait() {
    if (this.exited) return;
    const wait = async () => {
      let timer;
      try { await Promise.race([this.exit, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]); }
      finally { clearTimeout(timer); }
    };
    this.socket?.destroy();
    await wait();
    if (!this.exited) { try { this.terminal.kill('SIGKILL'); } catch {} await wait(); }
    if (!this.exited) throw Error('Pi did not stop');
  }
  async stop() {
    for (const wake of this.waiters) wake(); this.socket?.destroy(); try { this.terminal?.kill(); } catch {} this.server?.close();
  }
}
module.exports = { NativePiClient };
