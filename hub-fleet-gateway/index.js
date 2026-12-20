const fs = require('node:fs/promises');
const { watch } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const YAML = require('yaml');
const WebSocket = require('ws');
const { openQuic } = require('./quic');
const { createPiHandler } = require('./pi-state');
const { fleetGatewayRevision } = require('./fleet-gateway-manifest');
const { joinFleetTailnet } = require('./tailnet');

function hubUrl(value) {
  const u = new URL(value);
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw Error('Invalid Hub URL');
  return u.origin;
}
async function readYaml(file, fallback) {
  try { return YAML.parse(await fs.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT' && fallback !== undefined) return fallback; throw error; }
}
async function credentials(dir) {
  if (process.platform === 'win32') require('./windows-state').verifyWindowsState(dir);
  const data = await readYaml(path.join(dir, 'credentials.yaml'), {});
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid credentials file');
  return data;
}
async function request(url, token, options = {}) {
  const response = await fetch(url, { ...options, redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000), headers: { ...(options.headers || {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
  if (!response.ok) throw Error(`Hub request failed (HTTP ${response.status})`);
  return response.json();
}
async function ensureDeviceCredential(dir, input, enrollmentToken) {
  const url = hubUrl(input);
  const platform = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[process.platform];
  if (!platform) throw Error('Unsupported platform');
  const existing = await credentials(dir);
  enrollmentToken = (enrollmentToken || '').trim();
  if (!enrollmentToken && existing[url]) {
    const response = await fetch(`${url}/api/fleet/device/transports`, {
      headers: { Authorization: `Bearer ${existing[url]}` }, redirect: 'error', signal: AbortSignal.timeout(10000),
    });
    if (response.ok) return;
    if (response.status !== 401) throw Error(`Could not check device credential (HTTP ${response.status}); existing credential retained`);
    // An authoritative 401 retires the local credential (spec 63): the
    // device must enroll again with a fresh enrollment token.
    delete existing[url];
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const cleared = path.join(dir, `.credentials-${process.pid}-${require('node:crypto').randomBytes(8).toString('hex')}`);
    try {
      await fs.writeFile(cleared, YAML.stringify(existing), { mode: 0o600, flag: 'wx' });
      await fs.rename(cleared, path.join(dir, 'credentials.yaml'));
    } finally { await fs.rm(cleared, { force: true }); }
    throw Error(`Device credential for ${url} was rejected by the Hub; enroll again with a fresh enrollment token.`);
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await fs.chmod(dir, 0o700);
  // Fleet tailnet admission (spec 63): a Hub that manages a Headscale hands
  // this enrollment a single-use tagged key before redeem; the joined
  // address then proves the node to the Hub at redeem. A Hub without
  // Headscale answers 404 and enrollment proceeds plain.
  let tailnetAddress = undefined;
  if (enrollmentToken) {
    const address = await joinFleetTailnet(url, enrollmentToken, { log: message => console.error(message) });
    if (address) tailnetAddress = address;
  }
  const result = await request(`${url}/api/fleet/enroll`, enrollmentToken, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hostname: os.hostname(), platform, ...(tailnetAddress ? { tailnetAddress } : {}) }) });
  if (!/^[A-Za-z0-9_-]{43}$/.test(result.device_token || '')) throw Error('Invalid enrollment response');
  existing[url] = result.device_token;
  const temp = path.join(dir, `.credentials-${process.pid}-${require('node:crypto').randomBytes(8).toString('hex')}`);
  try {
    await fs.writeFile(temp, YAML.stringify(existing), { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, path.join(dir, 'credentials.yaml'));
  } finally { await fs.rm(temp, { force: true }); }
}
async function configuration(dir) {
  const data = await readYaml(path.join(dir, 'config.yaml'));
  if (!data || !Array.isArray(data.hubs)) throw Error('Configuration must contain a hubs list');
  const entries = data.hubs.map(entry => {
    const url = hubUrl(typeof entry === 'string' ? entry : entry?.url);
    const protocol = typeof entry === 'string' ? undefined : entry.protocol;
    if (protocol !== undefined && !['websocket', 'quic'].includes(protocol)) throw Error('Invalid transport');
    return { url, protocol };
  });
  if (new Set(entries.map(x => x.url)).size !== entries.length) throw Error('Duplicate Hub URL');
  return entries;
}
class Gateway {
  constructor(dir, options = {}) {
    this.dir = dir; this.connections = new Map(); this.log = options.log || (message => console.error(message));
    this.heartbeatInterval = options.heartbeatInterval || 10000;
    this.retryDelay = options.retryDelay || (seconds => Math.min(120000, seconds * 1000 * (0.8 + Math.random() * 0.4)));
    this.workingDirectory = undefined;
    this.handlePi = createPiHandler(options.createPiClient, { workingDirectory: () => this.workingDirectory,
      kanbanDbPath: path.join(dir, 'kanban.db'),
      onSessionsChanged: () => this.notifySessions(),
      onReplyCompleted: ({ session, completionId }) => this.notify('reply.completed', { session, completionId }) });
    this.stopped = false;
    void this.watchSessions();
  }
  notifySessions() { this.notify('sessions.changed'); }
  notify(op, fields = {}) {
    const event = JSON.stringify({ v: 1, type: 'event', op, ...fields });
    for (const state of this.connections.values()) if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(event);
  }
  async watchSessions() {
    try {
      const { getAgentDir } = await (await import('./pi-path.mjs')).installedPi();
      const sessions = path.join(getAgentDir(), 'sessions');
      await fs.mkdir(sessions, { recursive: true });
      if (this.stopped) return;
      this.sessionWatcher = watch(sessions, { recursive: true, persistent: false }, (kind, filename) => {
        const name = filename && path.basename(filename);
        if (this.sessionTimer || name?.startsWith('.fleet-kanban.json.') ||
          (kind !== 'rename' && name && name !== '.fleet-kanban.json' && !name.endsWith('.jsonl'))) return;
        this.sessionTimer = setTimeout(() => { this.sessionTimer = undefined; this.notifySessions(); }, 250);
        this.sessionTimer.unref();
      });
      this.sessionWatcher.on('error', () => this.log('Session monitoring unavailable'));
    } catch { this.log('Session monitoring unavailable'); }
  }
  async reload() {
    const config = await readYaml(path.join(this.dir, 'config.yaml'));
    if (config.default_working_directory !== undefined && (typeof config.default_working_directory !== 'string' || !path.isAbsolute(config.default_working_directory))) throw Error('Invalid default working directory');
    const entries = await configuration(this.dir);
    const secrets = await credentials(this.dir);
    if (this.stopped) return;
    this.workingDirectory = config.default_working_directory || os.homedir();
    const next = new Map(entries.map(entry => [entry.url, { ...entry, token: secrets[entry.url] }]));
    for (const [url, state] of this.connections) {
      const entry = next.get(url);
      if (!entry || entry.protocol !== state.entry.protocol || entry.token !== state.entry.token) { this.close(state); this.connections.delete(url); }
      else {
        next.delete(url);
        if (state.timer) { clearTimeout(state.timer); state.timer = undefined; state.a = 1; state.b = 1; this.connect(state); }
      }
    }
    for (const [url, entry] of next) {
      const state = { entry, closed: false, a: 1, b: 1 }; this.connections.set(url, state); this.connect(state);
    }
  }
  close(state) { state.closed = true; clearTimeout(state.timer); state.abort?.abort(); state.socket?.terminate(); }
  stop() { this.stopped = true; clearTimeout(this.sessionTimer); this.sessionWatcher?.close(); this.handlePi.stop(); for (const state of this.connections.values()) this.close(state); this.connections.clear(); }
  async connect(state) {
    const { url, token, protocol } = state.entry;
    try {
      if (!token) throw Error('No device credential; run hub-fleet-gateway enroll first');
      state.abort = new AbortController();
      const discovery = await request(`${url}/api/fleet/device/transports`, token, { signal: state.abort.signal });
      if (state.closed) return;
      if (discovery.protocol_version !== 1 || !Array.isArray(discovery.transports)) throw Error('Incompatible Fleet transport discovery');
      const preferred = Number(process.versions.node.split('.')[0]) >= 24 ? ['websocket', 'quic'] : ['websocket'];
      const selected = protocol || preferred.find(candidate => discovery.transports.includes(candidate));
      if (!selected || !discovery.transports.includes(selected)) throw Error(protocol ? `Selected ${protocol.toUpperCase()} transport unavailable` : 'No compatible Fleet transport available');
      let socket, quic, heartbeat;
      if (selected === 'quic') {
        quic = await openQuic(url, discovery.endpoints?.quic, token, state.abort.signal);
        if (state.closed) { quic.cancel(); return; }
        socket = quic.socket;
      } else {
        const wsUrl = new URL('/api/fleet/device/connect', url); wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        socket = new WebSocket(wsUrl, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10000, maxPayload: 1024 * 1024, followRedirects: false });
      }
      state.socket = socket;
      socket.on('message', data => {
        void this.handlePi(data, reply => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (socket.bufferedAmount > 4 * 1024 * 1024) { socket.terminate(); return; }
          socket.send(JSON.stringify(reply));
        }, socket);
      });
      socket.on('open', () => {
        state.a = 1; state.b = 1;
        socket.send(JSON.stringify({ v: 1, type: 'event', op: 'gateway.revision', revision: fleetGatewayRevision(this.dir) }));
        // Both transports must detect silently dead links (proxy/NAT drops
        // without a TCP reset), or a zombie socket never reconnects.
        let alive = true;
        socket.on('pong', () => { alive = true; });
        heartbeat = setInterval(() => {
          if (socket.readyState !== WebSocket.OPEN) return;
          if (!alive) { socket.terminate(); return; }
          alive = false;
          socket.ping();
        }, this.heartbeatInterval);
        heartbeat.unref();
        this.log('Hub connected');
      });
      socket.on('error', () => this.log('Hub transport connection failed'));
      socket.on('close', () => {
        clearInterval(heartbeat);
        this.handlePi.releaseScope(socket);
        if (!state.closed) { this.log('Hub disconnected'); this.retry(state); }
      });
      if (quic) {
        try { quic.start(); }
        catch (error) { if (socket.readyState === WebSocket.CONNECTING) state.socket = undefined; throw error; }
      }
    } catch (error) {
      if (!state.closed) { this.log(`Hub connection failed: ${error.message}`); this.retry(state); }
    }
  }
  retry(state) {
    const delay = this.retryDelay(state.a); [state.a, state.b] = [state.b, Math.min(120, state.a + state.b)];
    state.timer = setTimeout(() => { state.timer = undefined; this.connect(state); }, delay);
  }
}
module.exports = { Gateway, ensureDeviceCredential };
