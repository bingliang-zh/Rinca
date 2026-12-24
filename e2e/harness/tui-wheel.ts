import { fileURLToPath } from 'node:url';
import { buildSharedImage } from './image-builds.ts';
// A bare side-effect import: docker.ts fixes up the docker environment before
// testcontainers (imported below) snapshots it at module load.
import './docker.ts';
import { GenericContainer } from 'testcontainers';
import { chromium, type Browser } from 'playwright';

// The tui-wheel scenario reuses the hermetic Pi image (real npm-installed
// Pi, gateway runtime and hub server, built /app SPA bundle); only the
// entrypoint differs. The browser stays on the host: the hub serves the real
// built SPA, so no browser bits belong in the image. TUI_WHEEL_IMAGE pins an
// alternative gateway build (the pre-fix regression check).
const hubPort = 4000;

export interface TuiWheelEnvironment {
  base: string;
  /** Run a shell command inside the container. */
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  /** Read a JSON file out of the running container. */
  readJson<T>(path: string): Promise<T>;
  /** A host-side Chromium; every page shares one browser. */
  browser: Browser;
  stop(): Promise<void>;
}

export async function startTuiWheelEnvironment(): Promise<TuiWheelEnvironment> {
  // A pinned image (the pre-fix regression build) is used exactly as-is.
  const imageTag = process.env.TUI_WHEEL_IMAGE || await buildSharedImage('pi-image');
  // The .dockerignore excludes public/ and node_modules, so the built SPA
  // arrives as a container copy instead of a COPY layer: the image hash stays
  // independent of frontend builds. The entrypoint fails fast when the bundle
  // is missing, so this spec can never run against a stale or absent /app.
  const container = await new GenericContainer(imageTag)
    .withCommand(['bash', '/repo/e2e/tui-wheel/entrypoint.sh'])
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
