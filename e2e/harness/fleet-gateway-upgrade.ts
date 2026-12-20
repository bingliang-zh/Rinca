// See pi-image.ts: docker.ts must load first so testcontainers sees a working
// docker environment.
import './docker.ts';
import { buildSharedImage } from './image-builds.ts';
import { waitFor } from './pi-image.js';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';

const imageTag = 'hub-fleet-gateway-upgrade-e2e:e2e';
const hubPort = 4000;

export interface GatewayUpgradeEnvironment {
  container: StartedTestContainer;
  base: string;
  readFile(path: string): Promise<string>;
  exec(command: string): Promise<{ output: string; exitCode: number }>;
  stop(): Promise<void>;
}

/**
 * Boot the Gateway install/upgrade scenario. The image is a byte-identical
 * dependency chain to the Pi image E2E, so the two scenarios share every
 * docker layer except the final COPY.
 */
export async function startGatewayUpgradeEnvironment(): Promise<GatewayUpgradeEnvironment> {
  await buildSharedImage(imageTag, 'e2e/fleet-gateway-upgrade/Dockerfile');
  const container = await new GenericContainer(imageTag)
    .withCommand(['bash', '/repo/e2e/fleet-gateway-upgrade/entrypoint.sh'])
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

export { waitFor };
