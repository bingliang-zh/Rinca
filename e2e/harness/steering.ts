// A bare side-effect import: docker.ts fixes up the docker environment before
// testcontainers (imported below) snapshots it at module load.
import './docker.ts';
import { buildSharedImage } from './image-builds.ts';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';

// The steering scenario reuses the hermetic Pi image (real npm-installed Pi,
// gateway runtime and hub server); only the entrypoint differs.
const imageTag = 'hub-pi-image-e2e:e2e';
const hubPort = 4000;

export interface SteeringEnvironment {
  container: StartedTestContainer;
  base: string;
  /** Run a shell command inside the container. */
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  /** Read a JSON file out of the running container. */
  readJson<T>(path: string): Promise<T>;
  stop(): Promise<void>;
}

export async function startSteeringEnvironment(): Promise<SteeringEnvironment> {
  await buildSharedImage(imageTag, 'e2e/pi-image/Dockerfile');
  const container = await new GenericContainer(imageTag)
    .withCommand(['bash', '/repo/e2e/steering/entrypoint.sh'])
    .withExposedPorts(hubPort)
    .start();
  return {
    container,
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
