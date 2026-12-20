import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// dockerode (used by testcontainers) ignores `docker context`, so point it at
// the colima socket when the default path does not exist. A stale Docker
// Desktop credential helper would fail every registry lookup; the E2E images
// are all public, so fall back to an empty credential config.
export function ensureDockerHost(): void {
  if (process.env.DOCKER_HOST) return;
  if (existsSync('/var/run/docker.sock')) return;
  const colima = join(homedir(), '.colima', 'default', 'docker.sock');
  if (existsSync(colima)) {
    process.env.DOCKER_HOST = `unix://${colima}`;
    // Colima's virtiofs cannot mount the socket into the ryuk reaper container;
    // the harness stops what it starts, so skip the reaper.
    process.env.TESTCONTAINERS_RYUK_DISABLED = 'true';
  }
  neutralizeMissingCredentialHelper();
}

function neutralizeMissingCredentialHelper(): void {
  const configPath = join(homedir(), '.docker', 'config.json');
  if (!existsSync(configPath)) return;
  let credsStore: string | undefined;
  try { credsStore = JSON.parse(readFileSync(configPath, 'utf8')).credsStore; } catch { return; }
  if (!credsStore) return;
  try { execFileSync(`docker-credential-${credsStore}`, ['list'], { stdio: 'ignore' }); }
  catch {
    const dir = join(tmpdir(), 'hub-e2e-docker-config');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), '{}\n');
    process.env.DOCKER_CONFIG = dir;
  }
}

// Must run at import time: testcontainers snapshots the docker config path
// when its modules load, so the environment has to be fixed up first.
ensureDockerHost();
