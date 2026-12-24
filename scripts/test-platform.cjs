'use strict';
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const usage = `pnpm test:platform codex [--os windows]  (PowerShell 7 container, not a Windows VM)
pnpm test:platform codex --runtime  (host /bin/sh, PowerShell 7 and Python 3.11+)
pnpm test:platform engine|fleet [--os linux] [--auth on|off|all]  (container rehearsal)`;

function main(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    runtime: { type: 'boolean' }, help: { type: 'boolean' }, list: { type: 'boolean' }, os: { type: 'string' }, auth: { type: 'string' },
  } });
  if (!args.length || values.help || values.list) { console.log(usage); return 0; }
  const [target] = positionals;
  if (positionals.length !== 1 || !['engine', 'fleet', 'codex'].includes(target)) {
    console.error(usage); return 2;
  }
  if (target === 'codex') {
    if (values.auth !== undefined || (values.os !== undefined && (values.os !== 'windows' || values.runtime))) {
      console.error(usage); return 3;
    }
    const args = ['--filter', '@hub/e2e', 'exec', 'vitest', 'run', '--config',
      values.runtime ? 'vitest.codex-runtime.config.ts' : 'vitest.containers.config.ts', 'tests/platform/codex/'];
    return process.env.npm_execpath ? run(process.execPath, [process.env.npm_execpath, ...args]) : run('pnpm', args);
  }
  if (values.runtime) { console.error(usage); return 2; }
  if (values.os !== undefined && values.os !== 'linux') { console.error('Linux rehearsal only.'); return 3; }
  const auth = values.auth ?? 'all';
  if (!['off', 'on', 'all'].includes(auth)) { console.error(usage); return 2; }
  for (const mode of auth === 'all' ? ['off', 'on'] : [auth]) {
    const report = join(tmpdir(), `platform-${target}-${mode}-${randomUUID()}.json`);
    const status = run('bash', ['tests/platform/linux/run.sh', target, mode, 'container'], { ...process.env, PLATFORM_EVIDENCE: report });
    if (status) return status;
  }
  return 0;
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, { cwd: join(__dirname, '..'), env, stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status ?? (result.signal === 'SIGINT' ? 130 : 1);
}

try { process.exitCode = main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = error.code === 'ENOENT' ? 4 : 2; }
