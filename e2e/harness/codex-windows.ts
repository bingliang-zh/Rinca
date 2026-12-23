// A bare side-effect import: docker.ts fixes up the docker environment before
// testcontainers (imported below) snapshots it at module load.
import './docker.ts';
import { buildSharedImage } from './image-builds.ts';
import { GenericContainer, Network, type StartedNetwork } from 'testcontainers';

// Codex Windows-install E2E: the real hub (reusing the hermetic pi-image with
// a hub-only entrypoint) serves its anonymous /downloads/codex/install.ps1,
// and a PowerShell client container performs the manual's exact documented
// Windows install over irm|iex. Both containers share one testcontainers
// network so the client talks to the hub over the real HTTP route with the
// hub's own hostname as origin.
const hubImageTag = 'hub-pi-image-e2e:e2e';
const clientImageTag = 'hub-codex-windows-e2e:e2e';
const hubPort = 4000;

export interface CodexWindowsEnvironment {
  /** Hub base URL as the client container sees it. */
  clientBase: string;
  /** Run PowerShell inside the client container. */
  runPwsh(script: string): Promise<{ output: string; exitCode: number }>;
  /** Read a file out of the client container (installed configs, logs...). */
  readClientFile(path: string): Promise<string>;
  /** Run a shell command inside the client container. */
  execOnClient(command: string): Promise<{ output: string; exitCode: number }>;
  /** Read a file out of the hub container (keys, logs...). */
  readHubFile(path: string): Promise<string>;
  /** Copy a host file into the client container. */
  copyToClient(source: string, target: string): Promise<void>;
  stop(): Promise<void>;
}

export async function startCodexWindowsEnvironment(): Promise<CodexWindowsEnvironment> {
  // The hub and client tags are independent images; the tag-keyed map inside
  // buildSharedImage already serializes and dedupes builds per tag.
  await Promise.all([
    buildSharedImage(hubImageTag, 'e2e/pi-image/Dockerfile'),
    buildSharedImage(clientImageTag, 'e2e/codex-windows/Dockerfile'),
  ]);
  const network: StartedNetwork = await new Network().start();
  const hub = await new GenericContainer(hubImageTag)
    .withCommand(['bash', '/repo/e2e/codex-windows/hub-entrypoint.sh'])
    .withNetwork(network)
    .withNetworkAliases('codex-hub')
    .withExposedPorts(hubPort)
    .start();
  const client = await new GenericContainer(clientImageTag)
    .withEntrypoint(['tail', '-f', '/dev/null'])
    .withNetwork(network)
    .start();
  return {
    clientBase: `http://codex-hub:${hubPort}`,
    async runPwsh(script) {
      const result = await client.exec(['pwsh', '-NoProfile', '-Command', script]);
      return { output: result.output, exitCode: result.exitCode };
    },
    async readClientFile(path) {
      const result = await client.exec(['cat', path]);
      if (result.exitCode !== 0) throw Error(`readClientFile ${path} failed: ${result.output}`);
      return result.output;
    },
    async execOnClient(command) {
      const result = await client.exec(['bash', '-c', command]);
      return { output: result.output, exitCode: result.exitCode };
    },
    async readHubFile(path) {
      const result = await hub.exec(['cat', path]);
      if (result.exitCode !== 0) throw Error(`readHubFile ${path} failed: ${result.output}`);
      return result.output;
    },
    async copyToClient(source, target) {
      await client.copyFilesToContainer([{ source, target }]);
    },
    async stop() {
      await client.stop({ timeout: 15_000 });
      await hub.stop({ timeout: 15_000 });
      await network.stop();
    },
  };
}

export async function waitFor<T>(fn: () => Promise<T>, label: string, timeoutMs = 180_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try { return await fn(); } catch (error) { last = error; }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw Error(`${label} timed out: ${last instanceof Error ? last.message : String(last)}`);
}
