import { afterAll, beforeAll, expect, it } from 'vitest';
import { startPiImageEnvironment, waitFor, type PiImageEnvironment } from './harness/pi-image.js';

// Hermetic end-to-end for the Fleet Pi image preview: a clean container
// installs Pi from the npm registry, the real Pi read tool creates a session
// with an image (the source file is deleted), the real gateway connects to
// the real hub, and the owner's chunked HTTP download must be byte-exact
// while strangers and unknown references get nothing.

let env: PiImageEnvironment;
beforeAll(async () => { env = await startPiImageEnvironment(); });
afterAll(async () => { await env?.stop(); });

it('serves the Pi-read image byte-exact to its owner and refuses everyone else', async () => {
  // The entrypoint brings up the hub, fabricates the session and connects the
  // gateway; wait for the fabrication artifact before asserting.
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/gateway.log 2>&1')).output}`);
  }, 'container environment readiness', 180_000);
  const { stranger } = JSON.parse(await env.readFile('/tmp/keys.json'));
  // Auth-off container Hub (spec 63): the device and the browsing identity
  // are the Hub's trusted-LAN identity, so device reads are credential-free.
  const expected = JSON.parse(await env.readFile('/tmp/expected.json'));
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  const sessionPath = encodeURIComponent(expected.session);

  const { id: deviceId } = await waitFor(async () => {
    const { devices } = await (await fetch(`${env.base}/api/fleet/devices`)).json();
    if (!devices?.length) throw Error('no devices onboarded');
    return devices[0];
  }, 'device onboarding');

  // The snapshot must advertise an image reference, never image bytes.
  const snapshot = await waitFor(async () => {
    const response = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${sessionPath}`);
    if (!response.ok) throw Error(`snapshot HTTP ${response.status}`);
    return response.json();
  }, 'session snapshot (gateway spawns its Pi worker on first use)');
  expect(JSON.stringify(snapshot)).not.toContain(expected.bytes);
  const images = (snapshot.messages ?? []).flatMap((message: { images?: Array<{ id: string }> }) => message.images ?? []);
  expect(images).toHaveLength(1);

  // Download through the chunked route and compare with what Pi's read tool returned.
  const imageUrl = `${env.base}/api/fleet/devices/${deviceId}/sessions/${sessionPath}/images/${images[0].id}`;
  const response = await fetch(imageUrl);
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toBe(expected.mimeType);
  expect(Buffer.from(await response.arrayBuffer()).toString('hex')).toBe(expected.bytes);

  expect((await fetch(imageUrl, { headers: auth(stranger) })).status).toBe(404);
  expect((await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${sessionPath}/images/0-1-${'a'.repeat(64)}`)).status).toBe(404);
});
