import { runOnlinePreflight } from './preflightClient';
import type { PreflightCheckStatus, PreflightProfile } from './preflightTypes';
import { parseArgs } from 'node:util';

const lights: Record<PreflightCheckStatus, string> = {
  pass: '🟢',
  warning: '🟡',
  fail: '🔴',
  skipped: '⚪',
};

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    json: { type: 'boolean' },
    help: { type: 'boolean' },
    'base-url': { type: 'string' },
    'self-host-profile': { type: 'string' },
  } });
  if (values.help) {
    console.log('Usage: preflightCli [--base-url URL] [--json] [--self-host-profile quick|full]');
    console.log('Uses the online Admin API. Set AI_PROXY_HUB_ADMIN_COOKIE to an authenticated Admin session cookie.');
    console.log('Defaults are unchanged. Self-host full also runs real Agent tasks in disposable owner workspaces.');
    return;
  }
  const profile = values['self-host-profile'];
  // 'extended' is a retired alias; accept it for existing scripts and map to full.
  if (profile && !['quick', 'full', 'extended'].includes(profile)) {
    throw new Error('Invalid --self-host-profile; expected quick or full.');
  }
  const report = await runOnlinePreflight({
    baseUrl: values['base-url'] || `http://127.0.0.1:${process.env.PORT || 4000}`,
    cookie: process.env.AI_PROXY_HUB_ADMIN_COOKIE,
    ...(profile ? { profiles: { 'self-host': (profile === 'extended' ? 'full' : profile) as PreflightProfile } } : {}),
  });
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${lights[report.status]} AI Proxy Hub service preflight`);
    console.log(`   ${report.summary.pass} pass · ${report.summary.warning} warning · ${report.summary.fail} fail · ${report.summary.skipped} skipped · ${report.durationMs} ms`);
    let group = '';
    const byId = new Map(report.checks.map((row) => [row.id, row]));
    const depth = (rowId: string): number => {
      let value = 0;
      let current = byId.get(rowId);
      const seen = new Set<string>();
      while (current?.parentId && !seen.has(current.parentId)) {
        seen.add(current.parentId);
        value += 1;
        current = byId.get(current.parentId);
      }
      return value;
    };
    for (const row of report.checks) {
      if (row.group !== group) {
        group = row.group;
        console.log(`\n${group}`);
      }
      const indent = '  '.repeat(depth(row.id));
      console.log(`${indent}${lights[row.status]} ${row.label} (${row.durationMs} ms)`);
      console.log(`${indent}   ${row.reason}`);
    }
  }
  process.exitCode = report.status === 'fail' ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(`🔴 Preflight could not run: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
