import { fileURLToPath } from 'node:url';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GenericContainer } from 'testcontainers';

/* Every scenario file builds the same one or two image tags, and Vitest
   runs scenario files in separate processes, so an in-process promise map
   cannot stop two files from invoking docker for the same tag at once —
   concurrent builds of one context serialize badly inside the daemon and
   showed up as minutes of dead time. A tag-keyed directory lock (mkdir is
   atomic) serializes builds across processes; the promise map dedupes
   repeat builds inside one process. Whoever loses the race waits for the
   winner and then finds a warm docker layer cache instead of a second
   build. */
const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const builds = new Map<string, Promise<void>>();

async function acquireLock(tag: string): Promise<() => void> {
  const dir = join(tmpdir(), 'hub-e2e-image-builds');
  mkdirSync(dir, { recursive: true });
  const lock = join(dir, `${tag.replace(/[^a-zA-Z0-9]/g, '_')}.lock`);
  for (;;) {
    try {
      mkdirSync(lock);
      return () => rmSync(lock, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }
}

export function buildSharedImage(tag: string, dockerfile: string): Promise<void> {
  let build = builds.get(tag);
  if (!build) {
    build = (async () => {
      const release = await acquireLock(tag);
      try {
        // The pi-image Dockerfile uses `RUN --mount=type=cache`, which the
        // classic builder rejects ("the --mount option requires BuildKit")
        // on engines whose default is the legacy builder (Docker Desktop);
        // request the BuildKit build API explicitly.
        await GenericContainer.fromDockerfile(repoRoot, dockerfile).withBuildkit().build(tag);
      } finally {
        release();
      }
    })();
    builds.set(tag, build);
  }
  return build;
}
