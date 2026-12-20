import { afterAll, beforeAll, expect, it } from 'vitest';
import { startSteeringEnvironment, waitFor, type SteeringEnvironment } from './harness/steering.js';
// Hermetic end-to-end for steering visibility in Fleet chat: a clean container
// runs the real hub, gateway and a Pi worker whose turn streams against a
// local fixture model. While the turn is active, a message confirmed with
// Enter in the Pi TUI (the terminal-input route) must surface in the chat
// snapshot's `queued` steering list — and must not appear in `messages` until
// Pi consumes it — then land as a normal user message once delivered.

let env: SteeringEnvironment;
beforeAll(async () => { env = await startSteeringEnvironment(); });
afterAll(async () => { await env?.stop(); });

const STEERED = 'Check the failing auth test before you finish';

it('surfaces TUI-steered messages in the chat snapshot while the turn runs', async () => {
  await waitFor(async () => {
    if ((await env.exec('test -f /tmp/expected.json && test -f /tmp/keys.json')).exitCode === 0) return;
    throw Error(`environment not ready yet; hub log tail: ${(await env.exec('tail -5 /tmp/hub.log 2>&1; tail -5 /tmp/gateway.log 2>&1; tail -3 /tmp/fake-model.log 2>&1')).output}`);
  }, 'container environment readiness', 240_000);
  const { owner } = await env.readJson<{ owner: string }>('/tmp/keys.json');
  const { session } = await env.readJson<{ session: string }>('/tmp/expected.json');
  const auth = { authorization: `Bearer ${owner}` };
  const snapshot = (deviceId: string, session: string) =>
    fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}`, { headers: auth })
      .then(async response => {
        if (!response.ok) throw Error(`snapshot HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
        return response.json();
      });
  const { id: deviceId } = await waitFor(async () => {
    const { devices } = await (await fetch(`${env.base}/api/fleet/devices`, { headers: auth })).json();
    if (!devices?.length) throw Error('no devices onboarded');
    return devices[0];
  }, 'device onboarding');

  // First snapshot spawns the managed Pi worker; a quiet session reports no queue.
  const initial = await waitFor(async () => {
    const detail = await snapshot(deviceId, session);
    if (!detail.pi) throw Error('worker not attached yet');
    return detail;
  }, 'session snapshot (gateway spawns its Pi worker on first use)', 180_000);
  expect(initial.queued).toBeUndefined();

  // Drive the turn through the fixture model so the session streams.
  const model = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}/model`,
    { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'fixture', model: 'fixture' }) });
  expect(model.status).toBe(200);
  const prompt = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}/prompt`,
    { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'Slow task, take your time' }) });
  expect(prompt.status).toBe(200);

  await waitFor(async () => {
    if ((await snapshot(deviceId, session)).streaming === true) return;
    throw Error(`turn not streaming; gateway log tail: ${(await env.exec('tail -3 /tmp/gateway.log 2>&1')).output}`);
  }, 'streaming turn');

  // The chat change stream is what tells the browser to refetch; Pi's
  // queue_update must reach it as a `changed` frame.
  const events: Array<{ type: string }> = [];
  const eventsResponse = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}/events?mode=chat`,
    { headers: { ...auth, accept: 'text/event-stream' } });
  expect(eventsResponse.status).toBe(200);
  void (async () => {
    const reader = eventsResponse.body!.getReader(), decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6)));
        }
      }
    } catch { /* the stream ends with the container */ }
  })();

  // Enter in the Pi TUI: the terminal-input route writes to the real pty.
  const input = await fetch(`${env.base}/api/fleet/devices/${deviceId}/sessions/${encodeURIComponent(session)}/terminal/input`,
    { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ data: `${STEERED}\r` }) });
  expect(input.status).toBe(200);

  // The snapshot must expose the pending steering message, not hide it.
  const queuedSnapshot = await waitFor(async () => {
    const detail = await snapshot(deviceId, session);
    const steering: string[] = detail.queued?.steering ?? [];
    if (!steering.includes(STEERED)) throw Error(`no queued steering yet: ${JSON.stringify(detail.queued)}`);
    return detail;
  }, 'steering queue in snapshot', 30_000);
  expect(queuedSnapshot.streaming).toBe(true);
  expect(queuedSnapshot.messages.map((message: { text?: string }) => message.text)).not.toContain(STEERED);
  await waitFor(() => events.some(event => event.type === 'changed')
    ? Promise.resolve()
    : Promise.reject(Error(`no changed frame yet; events: ${JSON.stringify(events)}`)), 'queue_update reaches the chat stream', 30_000);
  await eventsResponse.body!.cancel().catch(() => {});

  // Release the stall; Pi consumes the steering message at the turn boundary.
  await env.exec("curl -fsS -X POST http://127.0.0.1:5100/finish");
  const delivered = await waitFor(async () => {
    const detail = await snapshot(deviceId, session);
    if (detail.streaming !== false) throw Error('turn still streaming');
    const texts = detail.messages.filter((message: { role: string }) => message.role === 'user').map((message: { text: string }) => message.text);
    if (!texts.some((text: string) => text.includes(STEERED))) throw Error(`steered message not delivered yet: ${JSON.stringify(texts)}`);
    return detail;
  }, 'steered message delivered', 60_000);
  expect(delivered.queued).toBeUndefined();
}, 600_000);
