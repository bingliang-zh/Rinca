import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { inject } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

// Workers are separate processes. Only the creator of the image directory
// builds; everyone else observes its result, not just a released lock.
export async function buildSharedImage(name: 'pi-image' | 'codex-windows'): Promise<string> {
  const dir = inject('imageBuildDir');
  const slot = join(dir, name);
  const tag = `rinca-${name}:${basename(dir)}`;
  const ready = join(slot, 'ready');
  const failed = join(slot, 'failed');
  try {
    mkdirSync(slot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const deadline = Date.now() + 840_000;
    while (!existsSync(ready)) {
      if (existsSync(failed)) throw Error(`Shared build failed: ${tag} (see builder output)`);
      if (Date.now() >= deadline) throw Error(`Timed out waiting for ${tag}`);
      await delay(250);
    }
    return tag;
  }
  try {
    // CLI BuildKit also handles the cache mounts on Docker Desktop, where
    // the equivalent Docker API build can hang even with a warm layer cache.
    console.log(`Building shared E2E image: ${tag}`);
    const context = name === 'codex-windows' ? 'tests/platform/codex' : 'e2e/pi-image';
    await promisify(execFile)('docker', ['build', '-f', `${context}/Dockerfile`, '-t', tag, '.'], {
      cwd: repoRoot, env: { ...process.env, DOCKER_BUILDKIT: '1' }, timeout: 840_000, maxBuffer: 64 * 1024 * 1024,
    });
    writeFileSync(ready, '');
    return tag;
  } catch (error) {
    writeFileSync(failed, '');
    throw error;
  }
}
