// Fleet browser-surface probe for the fleet-device lab suites (spec 63).
// Reads `apiKey`, `deviceId` and `expectSession` from stdin (never argv, so no
// credential is printed or listed in a process table), asks the Hub's own
// fleet session surface — the REST projection of the gateway's `sessions.list`
// device op — and asserts the expected persisted Pi session shows up.
const [apiKey, deviceId, expectSession] = require('node:fs').readFileSync(0, 'utf8').trim().split('\n');
(async () => {
  const response = await fetch(`http://127.0.0.1:4000/api/fleet/devices/${deviceId}/sessions?limit=50`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`sessions.list surface returned ${response.status}`);
  const body = await response.json();
  const ids = (body.sessions || []).map((session) => session.id);
  if (expectSession && !ids.includes(expectSession)) throw new Error(`fixture session missing from ${JSON.stringify(ids)}`);
  if (process.env.EXPECT_EMPTY === '1' && ids.length) throw new Error(`expected no sessions, got ${JSON.stringify(ids)}`);
  console.log(JSON.stringify({ count: ids.length, messageCounts: (body.sessions || []).map((s) => s.messageCount) }));
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
