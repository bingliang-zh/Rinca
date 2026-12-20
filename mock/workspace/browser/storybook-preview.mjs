import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

let shared;
let stopPreview;

after(() => stopPreview?.());

/** One Storybook preview per process; the suite hook stops it after the tests. */
async function launch() {
  const socket = createServer();
  await new Promise((ready, reject) => socket.once('error', reject).listen(0, '127.0.0.1', ready));
  const { port } = socket.address();
  await new Promise((closed, reject) => socket.close(error => error ? reject(error) : closed()));
  const origin = `http://127.0.0.1:${port}`;
  const manifest = createRequire(import.meta.url).resolve('storybook/package.json');
  const { bin } = JSON.parse(await readFile(manifest, 'utf8'));
  const server = spawn(process.execPath, [resolve(dirname(manifest), bin), 'dev', '-p', String(port),
    '--exact-port', '--host', '127.0.0.1', '--no-open', '--ci'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let stopped;
  const finished = new Promise(done => {
    server.once('error', error => { stopped = error; done(); });
    server.once('exit', (code, signal) => { stopped = Error(`Storybook exited (${code ?? signal})`); done(); });
  });
  stopPreview = async () => {
    if (stopped) return;
    server.kill('SIGTERM');
    await Promise.race([finished, delay(5_000, undefined, { ref: false })]);
    if (!stopped) {
      server.kill('SIGKILL');
      await finished;
    }
  };

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (stopped) throw stopped;
    try {
      const response = await fetch(`${origin}/index.json`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok && (await response.json()).entries) return origin;
    } catch { /* Preview is still starting. */ }
    await delay(250);
  }
  throw Error(`Storybook was not ready at ${origin} after 45 seconds`);
}

export function storybookPreview() {
  if (process.env.STORYBOOK_URL) return Promise.resolve(process.env.STORYBOOK_URL.replace(/\/$/, ''));
  shared ??= launch();
  return shared;
}
