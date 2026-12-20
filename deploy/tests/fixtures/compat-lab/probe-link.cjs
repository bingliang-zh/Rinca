// Secrets are read from stdin and never printed or placed in argv.
const fs = require('node:fs');
const [id, address, inference, monitor, control] = fs.readFileSync(0, 'utf8').trim().split('\n');
const base = `http://127.0.0.1:9193/__compat_link/${id}/${address}`;
const endpoints = [
  ['/v1/models', inference],
  ['/metrics', inference],
  ['/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot', monitor, true],
  ['/hub.hardware.control.v1.HardwareControlService/GetStatus', control, true],
];
(async () => {
  for (const [path, token, connect] of endpoints) {
    const opts = { method: connect ? 'POST' : 'GET', body: connect ? '{}' : undefined, signal: AbortSignal.timeout(6000),
      headers: { Authorization: `Bearer ${token}`, ...(connect ? { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1' } : {}) } };
    const response = await fetch(base + path, opts);
    const body = await response.json().catch(() => ({}));
    const expected = process.env.EXPECT_STATUS;
    if (expected && response.status !== Number(expected)) throw new Error(`${path} returned ${response.status}, expected ${expected}`);
    console.log(JSON.stringify({ path, status: response.status, keys: Object.keys(body), error: body.code }));
  }
})().catch(err => { console.error(err.message); process.exitCode = 1; });
