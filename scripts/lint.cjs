#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const appChecks = [
  ['i18n', 'lint-i18n.cjs'],
  ['Browser-local time', 'lint-browser-local-time.cjs'],
  ['Design rules', 'lint-design.cjs'],
  ['Shared password fields', 'lint-secret-input.cjs'],
];
const routeChecks = [
  ['Route paths and v1 allowlist', 'lint-route-paths.cjs'],
  ['Route path formatting', 'format-route-paths.cjs', '--check'],
];
const repoChecks = [
  ['Package scripts order', 'lint-package-scripts.cjs', '--check'],
];

function main(args) {
  const mode = args[0];
  if (args.length > 1 || (args.length && !['--app', '--fix'].includes(mode))) {
    console.error('Usage: pnpm lint [--fix]');
    return 1;
  }
  const checks = mode === '--fix' ? [['Route path autofix', 'fix-route-paths.cjs'], ['Package scripts sort', 'lint-package-scripts.cjs', '--fix']]
    : mode === '--app' ? appChecks : [...appChecks, ...routeChecks, ...repoChecks];
  const failed = [];
  for (const [name, file, ...options] of checks) {
    console.log(`\n[lint] ${name}`);
    const result = spawnSync(process.execPath, [path.join(__dirname, file), ...options], {
      cwd: path.join(__dirname, '..'), stdio: 'inherit',
    });
    if (result.error) console.error(result.error.message);
    if (result.signal) console.error(`Interrupted by ${result.signal}.`);
    if (result.status !== 0) failed.push(name);
  }
  if (failed.length) {
    console.error(`\n[lint] Failed: ${failed.join(', ')} (${failed.length}/${checks.length}).`);
    return 1;
  }
  console.log(`\n[lint] Passed ${checks.length}/${checks.length}.`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
