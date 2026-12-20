const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

test('loads Pi SDK and CLI from the executable on PATH without a private fallback', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-pi-'));
  const previous = process.env.PATH;
  try {
    const bin = path.join(dir, 'bin'), pkg = path.join(dir, 'pi-package');
    await fs.mkdir(bin); await fs.mkdir(pkg);
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0', type: 'module', main: 'index.js' }));
    await fs.writeFile(path.join(pkg, 'index.js'), 'export class InteractiveMode {}\nexport function createAgentSessionRuntime() {}\nexport class SessionManager { static listAll() {} }');
    await fs.writeFile(path.join(pkg, 'cli.js'), '', { mode: 0o755 });
    await fs.symlink(path.join(pkg, 'cli.js'), path.join(bin, 'pi'));
    process.env.PATH = bin;
    const { installedPi } = await import('../pi-path.mjs');
    assert.equal((await installedPi('linux')).cliPath, await fs.realpath(path.join(pkg, 'cli.js')));
    await fs.unlink(path.join(bin, 'pi'));
    await assert.rejects(installedPi('linux'), /not on the service PATH/);
  } finally { process.env.PATH = previous; await fs.rm(dir, { recursive: true, force: true }); }
});

test('loads the Windows npm package without executing its command shim', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gateway-pi-win-'));
  const previous = process.env.PATH;
  try {
    const pkg = path.join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent');
    await fs.mkdir(pkg, { recursive: true });
    await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', type: 'module', main: 'index.js', bin: { pi: 'cli.js' } }));
    await fs.writeFile(path.join(pkg, 'index.js'), 'export class InteractiveMode {}\nexport function createAgentSessionRuntime() {}\nexport class SessionManager { static listAll() {} }');
    process.env.PATH = dir;
    const { installedPi } = await import('../pi-path.mjs');
    assert.equal((await installedPi('win32')).cliPath, path.join(await fs.realpath(pkg), 'cli.js'));
  } finally { process.env.PATH = previous; await fs.rm(dir, { recursive: true, force: true }); }
});
