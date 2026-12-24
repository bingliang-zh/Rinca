import './docker.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext { imageBuildDir: string }
}

// Allocate one namespace per Vitest run. No stale locks or mutable tags shared
// between runs, and a focused run never builds a client it doesn't need.
export default function setup(project: TestProject) {
  const dir = mkdtempSync(join(tmpdir(), 'rinca-e2e-'));
  project.provide('imageBuildDir', dir);
  return () => {
    for (const name of readdirSync(dir)) {
      if (!existsSync(join(dir, name, 'ready'))) continue;
      const tag = `rinca-${name}:${basename(dir)}`;
      try { execFileSync('docker', ['image', 'rm', '--no-prune', tag], { stdio: 'ignore' }); }
      catch { console.warn(`Could not remove temporary image ${tag}`); }
    }
    rmSync(dir, { recursive: true, force: true });
  };
}
