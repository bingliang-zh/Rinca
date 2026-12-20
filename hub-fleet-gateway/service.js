'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Gateway } = require('./app/index');
const windows = process.platform === 'win32';
const dir = windows ? __dirname : path.join(os.homedir(), '.hub-fleet-gateway');
if (windows && process.argv[2]) process.env.PATH = `${process.argv[2]}${path.delimiter}${process.env.PATH || ''}`;
const status = path.join(dir, 'service-status.json');
let writing = false, stopped = false;
const log = message => windows ? require('node:fs').appendFileSync(path.join(dir, 'gateway.log'), `${message}\n`) : console.log(message);
const gateway = new Gateway(dir, { log });
async function publish() {
  if (writing || stopped) return;
  writing = true;
  const temp = `${status}.${process.pid}`;
  try {
    const connected = [...gateway.connections].filter(([, value]) => value.socket?.readyState === 1).map(([url]) => url);
    await fs.writeFile(temp, JSON.stringify({ pid: process.pid, time: Date.now(), connected }), { mode: 0o600 });
    await fs.rename(temp, status);
  } finally { await fs.rm(temp, { force: true }); writing = false; }
}
(async () => {
  await gateway.reload();
  await publish();
  let reloading = Promise.resolve();
  process.on('SIGHUP', () => {
    reloading = reloading.then(() => gateway.reload()).then(publish).catch(error => console.error(`Configuration reload failed: ${error.message}`));
  });
  const timer = setInterval(() => { void publish().catch(() => {}); }, 1000);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    stopped = true; clearInterval(timer); gateway.stop();
    void fs.rm(status, { force: true }).finally(() => { process.exitCode = 0; });
  });
})().catch(error => { log(error.message); gateway.stop(); process.exitCode = 1; });
