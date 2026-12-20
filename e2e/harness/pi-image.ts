// A bare side-effect import: docker.ts fixes up the docker environment before
// testcontainers (imported below) snapshots it at module load. A named import
// of an unused binding would be dropped by the SSR transform.
import './docker.ts';
import { buildSharedImage } from './image-builds.ts';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';

const imageTag = 'hub-pi-image-e2e:e2e';
const hubPort = 4000;

export interface PiImageEnvironment {
  container: StartedTestContainer;
  base: string;
  /** Read a file out of the running container (keys, expected bytes, logs...). */
  readFile(path: string): Promise<string>;
  /** Run a shell command inside the container. */
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  stop(): Promise<void>;
}

export async function startPiImageEnvironment(): Promise<PiImageEnvironment> {
  // Build is cached by the docker daemon: the npm-installed Pi and the
  // workspace dependency layers only rebuild when the manifests change.
  await buildSharedImage(imageTag, 'e2e/pi-image/Dockerfile');
  const container = await new GenericContainer(imageTag)
    .withCommand(['bash', '/repo/e2e/pi-image/entrypoint.sh'])
    .withExposedPorts(hubPort)
    .start();

  return {
    container,
    base: `http://127.0.0.1:${container.getMappedPort(hubPort)}`,
    async readFile(path) {
      const result = await container.exec(['cat', path]);
      if (result.exitCode !== 0) throw Error(`readFile ${path} failed: ${result.output}`);
      return result.output;
    },
    async exec(command) {
      const result = await container.exec(['bash', '-c', command]);
      return { output: result.output, exitCode: result.exitCode };
    },
    async stop() {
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
