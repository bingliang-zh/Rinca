import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const fixtures: string[] = [];

/** Writes a minimal /proc and /sys tree so an agent produces the same values on
 *  any machine, which keeps contract and end-to-end tests deterministic. */
export function writeAgentFixture(root: string): string {
  fixtures.push(root);
  const file = (relative: string, contents: string) => {
    const path = join(root, relative);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, contents);
  };
  file('proc/sys/kernel/random/boot_id', '11111111-2222-3333-4444-555555555555\n');
  file('proc/uptime', '3600.50 7000.00\n');
  file('proc/cpuinfo', 'processor\t: 0\nprocessor\t: 1\nprocessor\t: 2\nprocessor\t: 3\n');
  file('proc/stat', 'cpu  100 20 30 800 40 0 0 10 0 0\ncpu0 50 10 15 400 20 0 0 5 0 0\n');
  file('proc/loadavg', '1.20 0.90 0.60 2/300 42\n');
  file('proc/meminfo', 'MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n');
  mkdirSync(join(root, 'mnt/data'), { recursive: true });
  file('proc/1/mountinfo', '36 35 8:1 / /mnt/data rw,relatime - ext4 /dev/sda1 rw\n');
  file('sys/dev/block/8:1', '');
  file('sys/class/hwmon/hwmon0/name', 'coretemp\n');
  file('sys/class/hwmon/hwmon0/temp1_input', '45000\n');
  file('sys/class/hwmon/hwmon0/temp1_label', 'Package id 0\n');
  file('sys/class/hwmon/hwmon0/temp1_max', '100000\n');
  return root;
}

/** Removes every fixture written by this module. Call it from `afterAll`. */
export function removeAgentFixtures(): void {
  for (const root of fixtures) rmSync(root, { recursive: true, force: true });
  fixtures.length = 0;
}
