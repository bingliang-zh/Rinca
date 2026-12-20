import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The contract and end-to-end gates all need the same thing: a real agent binary
// built from this commit and running against injected configuration. Keeping it
// here means one place to fix when the agent's startup output or lifecycle moves.

const temporary: string[] = [];
const processes: ChildProcess[] = [];

/** Stops the agents started so far. Build directories survive, because a suite
 *  usually starts one agent per case against the same binary. */
export function stopAgents(): void {
  for (const child of processes) child.kill();
  processes.length = 0;
}

/** Stops the agents and removes every directory this module created. Call it from
 *  `afterAll`. */
export function removeAgentDirs(): void {
  stopAgents();
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
  temporary.length = 0;
}

/** Compiles one agent command into a throwaway directory. */
export function buildGoAgent(binaryName: string, packagePath: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'hub-agent-build-'));
  temporary.push(directory);
  const binary = join(directory, binaryName);
  execFileSync('go', ['build', '-o', binary, packagePath], {
    cwd: join(__dirname, '../../..'),
    stdio: 'inherit',
    timeout: 180_000,
  });
  return binary;
}

/** Starts one agent on an ephemeral port and resolves its base URL. */
export async function startGoAgent(binary: string, env: Record<string, string>): Promise<string> {
  const child = spawn(binary, [], {
    // Port 0 asks the kernel for a free port, which the agent logs after
    // binding. The standard logger writes to stderr.
    env: { ...process.env, ...env, HARDWARE_AGENT_PORT: '0', HARDWARE_CONTROL_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  processes.push(child);

  const failure = new Promise<never>((_, reject) => {
    child.once('exit', (code) => reject(new Error(`${binary} exited with ${code}`)));
    child.once('error', reject);
    setTimeout(() => reject(new Error(`${binary} did not start within 20s`)), 20_000);
  });
  const address = new Promise<string>((resolve) => {
    let buffered = '';
    const consume = (chunk: string | Buffer) => {
      buffered += chunk.toString();
      const match = /listening on (\S+)/.exec(buffered);
      if (match) resolve(`http://${match[1]}`);
    };
    for (const stream of [child.stderr, child.stdout]) {
      stream.setEncoding('utf8');
      stream.on('data', consume);
    }
  });
  return Promise.race([address, failure]);
}
