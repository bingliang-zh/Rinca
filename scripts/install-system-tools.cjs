'use strict';

// Install system prerequisites on supported platforms during pnpm install.
const { spawnSync } = require('node:child_process');

function installSystemTools({ platform = process.platform, run = spawnSync, log = console.log } = {}) {
  if (platform !== 'darwin') return;
  const available = command => {
    const result = run(command, ['--version'], { stdio: 'ignore' });
    return !result.error && result.status === 0;
  };
  // Go uses "go version", rather than "go --version".
  const goAvailable = () => {
    const result = run('go', ['version'], { stdio: 'ignore' });
    return !result.error && result.status === 0;
  };
  const missing = [['buf', available('buf')], ['go', goAvailable()]].filter(([, found]) => !found).map(([name]) => name);
  if (!missing.length) { log('[system-tools] buf and go are already available.'); return; }
  if (!available('brew')) throw Error(`Missing ${missing.join(', ')}. Install Homebrew (https://brew.sh/) and run pnpm install again, or install the tools and add them to PATH.`);
  log(`[system-tools] Installing ${missing.join(', ')} with Homebrew...`);
  const result = run('brew', ['install', ...missing], { stdio: 'inherit' });
  if (result.error || result.status !== 0) throw Error(`Homebrew could not install ${missing.join(', ')}; run brew install ${missing.join(' ')} and retry pnpm install.`);
  const unavailable = missing.filter(name => !(name === 'go' ? goAvailable() : available(name)));
  if (unavailable.length) throw Error(`${unavailable.join(', ')} installed but not available on PATH. Add the Homebrew bin directory to PATH and retry pnpm install.`);
}

if (require.main === module) {
  try { installSystemTools(); }
  catch (error) { console.error(`[system-tools] ${error.message}`); process.exitCode = 1; }
}
module.exports = { installSystemTools };
