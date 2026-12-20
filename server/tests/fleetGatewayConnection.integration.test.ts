import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { hashPassword } from '../src/security';
import { createGatewayReleaseDir, removeGatewayReleaseDir } from './helpers/fleetGatewayRelease';
import { paths } from '../src/paths';

async function availableUdpPort(): Promise<number> {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, '127.0.0.1', resolve);
    });
    return socket.address().port;
  } finally { socket.close(); }
}

for (const protocol of ['websocket', 'quic'] as const) {
  it.skipIf(protocol === 'quic' && Number(process.versions.node.split('.')[0]) < 24)(
    `connects the Gateway and runs a Pi request over ${protocol}`,
    async () => {
      vi.resetModules();
      const dir = mkdtempSync(join(tmpdir(), 'gateway-hub-'));
      vi.stubEnv('AI_PROXY_HUB_DATA_DIR', dir);
      // The Hub only publishes a Gateway release (and thus an upgradable
      // revision) when the data dir carries the Go programs; materialize
      // placeholders so the gatewayUpgradable assertion is non-vacuous.
      const releaseDir = createGatewayReleaseDir();
      vi.stubEnv('AI_PROXY_HUB_DATA_DIR', releaseDir);
      writeFileSync(join(releaseDir, 'credentials.json'), JSON.stringify({ adminUsername: 'admin', adminPasswordHash: hashPassword('pw'), sessionEpoch: 1 }));
      new DatabaseSync(join(releaseDir, 'hub.db')).close();
      const db = await import('../src/db');
      const server = (await import('../src/server')).createRuntimeServer();
      const { createKey } = await import('../src/auth');
      const { startFleetHttp3, stopFleetHttp3 } = await import('../src/fleetHttp3');
      const { Gateway, ensureDeviceCredential } = require('../../e2e/vendor/hub-fleet-gateway-legacy/index.js');
      const { openQuic } = require('../../e2e/vendor/hub-fleet-gateway-legacy/quic.js');
      const gatewayDir = join(dir, 'gateway');
      const piState = { version: 'integration-test' };
      const gateway = new Gateway(gatewayDir, {
        log: () => {},
        createPiClient: async () => ({ start: async () => {}, getState: async () => piState, stop: async () => {} }),
      });
      const previousCAs = protocol === 'quic' ? getCACertificates('default') : undefined;
      try {
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const base = `http://localhost:${port}`;
        const key = createKey('gateway').key;
        const mint = await fetch(`${base}/api/fleet/enrollments`, { method: 'POST', headers: { authorization: `Bearer ${key}` } });
        const { token: enrollmentToken } = await mint.json();
        await ensureDeviceCredential(gatewayDir, base, enrollmentToken);
        const tcpUpgrade = vi.fn();
        if (protocol === 'quic') {
          const cert = join(dir, 'cert.pem');
          const tlsKey = join(dir, 'key.pem');
          execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', tlsKey, '-out', cert, '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
          const udpPort = await availableUdpPort();
          for (const [setting, value] of Object.entries({ CERT_FILE: cert, KEY_FILE: tlsKey, ADDRESS: '127.0.0.1', PUBLIC_HOST: '127.0.0.1', PORT: String(udpPort), PUBLIC_PORT: String(udpPort) })) {
            vi.stubEnv(`FLEET_HTTP3_${setting}`, value);
          }
          expect(await startFleetHttp3()).toBe(true);
          const endpoint = { host: '127.0.0.1', port: udpPort };
          const token = readFileSync(join(gatewayDir, 'credentials.yaml'), 'utf8').trim().split(': ').at(-1);
          const native = ['darwin', 'linux'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch);
          if (native) {
            vi.stubEnv('FLEET_QUIC_CA_FILE', undefined);
            await expect(openQuic(base, endpoint, token, AbortSignal.timeout(5000))).rejects.toThrow('Fleet QUIC connection failed');
            setDefaultCACertificates([...previousCAs!, readFileSync(cert, 'utf8')]);
          }
          vi.stubEnv('FLEET_QUIC_CA_FILE', cert);
          await expect(openQuic('https://wrong.invalid', endpoint, token, AbortSignal.timeout(5000))).rejects.toThrow('Fleet QUIC connection failed');
          await expect(openQuic(base, endpoint, 'a'.repeat(43), AbortSignal.timeout(5000))).rejects.toMatchObject({ cause: { message: 'Fleet QUIC upgrade rejected' } });
          (await openQuic(base, endpoint, token, AbortSignal.timeout(5000))).cancel();
          if (native) vi.stubEnv('FLEET_QUIC_CA_FILE', undefined);
          server.on('upgrade', tcpUpgrade);
        }
        writeFileSync(join(gatewayDir, 'config.yaml'), `hubs:\n  - url: ${base}\n    protocol: ${protocol}\n`);
        await gateway.reload();
        await vi.waitFor(() => expect([...gateway.connections.values()][0].socket?.readyState).toBe(1), { timeout: 4000 });
        const headers = { authorization: `Bearer ${key}` };
        const { devices: [device] } = await (await fetch(`${base}/api/fleet/devices`, { headers })).json();
        expect(device.gatewayUpgradable).toBe(true);
        const state = await fetch(base + paths.fleet.devicesByIdPiState.replace(':id', device.id), { method: 'POST', headers });
        expect(state.status).toBe(200);
        expect(await state.json()).toMatchObject(piState);
        if (protocol === 'quic') expect(tcpUpgrade).not.toHaveBeenCalled();
        await fetch(`${base}/api/fleet/devices/${device.id}`, { method: 'DELETE', headers });
        await vi.waitFor(() => expect([...gateway.connections.values()][0].socket?.readyState).toBe(3));
      } finally {
        gateway.stop();
        await stopFleetHttp3();
        await new Promise<void>(resolve => server.close(() => resolve()));
        db.closeDbForTests();
        if (previousCAs) setDefaultCACertificates(previousCAs);
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
        removeGatewayReleaseDir(releaseDir);
      }
    }, 25000,
  );
}
