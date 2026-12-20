import { fileURLToPath } from 'node:url';
// A bare side-effect import: docker.ts fixes up the docker environment before
// testcontainers (imported below) snapshots it at module load.
import './docker.ts';
import { buildSharedImage } from './image-builds.ts';
import { GenericContainer } from 'testcontainers';
import { chromium, type Browser } from 'playwright';

// The chat-paging and chat-open-large scenarios reuse the hermetic Pi image
// (the hub runtime and dependency layers are shared; no Pi process ever
// starts — the device side is their mocks); only the entrypoint and mock
// script differ. The browser stays on the host: the hub serves the real
// built SPA, so no browser bits belong in the image.
const imageTag = 'hub-pi-image-e2e:e2e';
const hubPort = 4000;

export interface ChatPagingEnvironment {
  base: string;
  /** Run a shell command inside the container. */
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  /** Read a JSON file out of the running container. */
  readJson<T>(path: string): Promise<T>;
  /** A host-side Chromium; every page shares one browser. */
  browser: Browser;
  stop(): Promise<void>;
}

export async function startChatPagingEnvironment(scenario = 'chat-paging'): Promise<ChatPagingEnvironment> {
  if (!/^e2e\/[a-z0-9-]+\/entrypoint\.sh$/.test(`e2e/${scenario}/entrypoint.sh`)) throw Error(`Unknown scenario: ${scenario}`);
  await buildSharedImage(imageTag, 'e2e/pi-image/Dockerfile');
  // The .dockerignore excludes public/ and node_modules, so the built SPA
  // arrives as a container copy instead of a COPY layer: the image hash stays
  // independent of frontend builds. The entrypoint fails fast when the bundle
  // is missing, so this spec can never run against a stale or absent /app.
  const container = await new GenericContainer(imageTag)
    .withCommand(['bash', `/repo/e2e/${scenario}/entrypoint.sh`])
    .withCopyDirectoriesToContainer([{ source: fileURLToPath(new URL('../../public/app', import.meta.url)), target: '/repo/public/app' }])
    .withExposedPorts(hubPort)
    .start();
  const browser = await chromium.launch();
  return {
    base: `http://127.0.0.1:${container.getMappedPort(hubPort)}`,
    async exec(command) {
      const result = await container.exec(['bash', '-c', command]);
      return { output: result.output, exitCode: result.exitCode };
    },
    async readJson<T>(path: string): Promise<T> {
      const result = await container.exec(['cat', path]);
      if (result.exitCode !== 0) throw Error(`readJson ${path} failed: ${result.output}`);
      return JSON.parse(result.output) as T;
    },
    browser,
    async stop() {
      await browser.close();
      await container.stop({ timeout: 15_000 });
    },
  };
}

export async function waitFor<T>(fn: () => Promise<T>, label: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try { return await fn(); } catch (error) { last = error; }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw Error(`${label} timed out: ${last instanceof Error ? last.message : String(last)}`);
}
