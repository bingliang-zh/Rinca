import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The Hub publishes the Gateway programs as cross-compiled binaries under
// `<AI_PROXY_HUB_DATA_DIR>/hub-fleet-gateway/` (the same delivery shape
// `hub-engine-daemon` uses). Tests point the data dir at a temp directory and
// materialize one placeholder per supported platform here, so the download
// surface runs its real publish path without a Go cross-build.

/** Every Gateway program member name one Hub release publishes. */
export function publishedBinaryNames(): string[] {
  return ['darwin-arm64', 'darwin-amd64', 'linux-arm64', 'linux-amd64'].map(target => `hub-fleet-gateway-${target}`)
    .concat('hub-fleet-gateway-windows-amd64.exe');
}

/**
 * Create a fresh Hub data dir holding one placeholder Gateway binary per
 * supported platform, and return it. The caller owns removal.
 */
export function createGatewayReleaseDir(contents = 'fake-gateway-program'): string {
  const dataDir = mkdtempSync(join(tmpdir(), 'hub-fleet-gateway-release-'));
  const binaries = join(dataDir, 'hub-fleet-gateway');
  mkdirSync(binaries, { recursive: true });
  for (const name of publishedBinaryNames()) writeFileSync(join(binaries, name), `${contents}:${name}\n`, { mode: 0o755 });
  return dataDir;
}

/** Remove a data dir created by {@link createGatewayReleaseDir}. */
export function removeGatewayReleaseDir(dataDir: string): void {
  rmSync(dataDir, { recursive: true, force: true });
}
