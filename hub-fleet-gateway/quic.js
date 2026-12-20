const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { isIP } = require('node:net');
const { getCACertificates } = require('node:tls');
const WebSocket = require('ws');

function authority({ host, port } = {}) {
  if (typeof host !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid Fleet QUIC endpoint');
  const name = host.replace(/^\[(.*)\]$/, '$1');
  if (isIP(name) === 6) return `[${name}]:${port}`;
  if (!/^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.?$/i.test(host)) throw Error('Invalid Fleet QUIC endpoint');
  return `${host}:${port}`;
}

async function openQuic(url, endpoint, token, shutdown) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw Error('Fleet QUIC requires Node.js 24 or newer');
  const target = authority(endpoint);
  const origin = new URL(url);
  const nativePlatform = ['darwin', 'linux'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch);
  const caFile = process.env.FLEET_QUIC_CA_FILE || (!nativePlatform && process.env.NODE_EXTRA_CA_CERTS);
  if (!nativePlatform && !caFile) throw Error('Fleet QUIC requires a PEM CA file on this platform');
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(10000)]);
  const { connectAsync } = await import('@currentspace/http3').catch(() => {
    throw Error('Fleet QUIC client unavailable; install or upgrade Gateway under Node.js 24 or newer');
  });
  let session;
  const destroy = () => { if (session) void session.destroy().catch(() => {}); };
  try {
    // This client takes the first item of a CA array. The native backend
    // accepts a PEM bundle as one value; WASM is configured with one PEM CA.
    const ca = caFile ? await readFile(caFile, { signal }) : getCACertificates('default').join('\n');
    session = await connectAsync(target, {
      servername: origin.hostname.replace(/^\[(.*)\]$/, '$1'), ca, signal,
      rejectUnauthorized: true, allow0RTT: false, runtimeMode: caFile ? 'wasm' : 'portable',
    });
    session.on('error', destroy);
    const stream = session.request({
      ':method': 'CONNECT', ':protocol': 'websocket', ':scheme': 'https',
      ':authority': origin.host, ':path': '/api/fleet/device/connect',
      'sec-websocket-version': '13', authorization: `Bearer ${token}`,
    }, { endStream: false });
    // Avoid unhandled errors while awaiting CONNECT and before ws owns the stream.
    stream.on('error', destroy);
    const [headers] = await once(stream, 'response', { signal });
    const status = Number(headers[':status']);
    if (!(status >= 200 && status < 300) || headers['sec-websocket-protocol'] || headers['sec-websocket-extensions']) {
      throw Error('Fleet QUIC upgrade rejected');
    }
    const socket = new WebSocket(null, undefined, { autoPong: true });
    socket.once('close', destroy);
    return {
      socket,
      start() {
        try {
          shutdown.throwIfAborted();
          if (stream.destroyed || stream.readableEnded) throw Error('Fleet QUIC stream closed');
          // ws normally attaches this framer after an HTTP/1.1 handshake. Here
          // CONNECT already succeeded; use client masking on the HTTP/3 duplex.
          socket._isServer = false;
          socket.setSocket(stream, Buffer.alloc(0), { maxPayload: 1024 * 1024 });
        } catch (error) { destroy(); throw error; }
      },
      cancel: destroy,
    };
  } catch (error) {
    destroy();
    // Underlying transport errors can include endpoint or TLS details.
    throw Error('Fleet QUIC connection failed', { cause: error });
  }
}

module.exports = { openQuic };
