// Drive the real macOS/Linux connector interactively and report what happened.
//
// connect.sh pairs against the staged tree through the terminal, so the E2E has to
// answer its questions like a person would. node-pty (a Gateway dependency) gives
// a real terminal in a container where a plain pipe would not: the connector
// insists on /dev/tty and refuses to run without one.
const fs = await import('node:fs');
const { join } = await import('node:path');
const { createRequire } = await import('node:module');
// node-pty is a CommonJS package resolved from the workspace's gateway tree.
const pty = createRequire(join(process.env.REPO_ROOT || '/repo', 'gateway/package.json'))('node-pty');

const [, , script, key, workingDirectory, ...extra] = process.argv;
const home = process.env.HOME;
fs.mkdirSync(home, { recursive: true });

const proc = pty.spawn('/bin/bash', [script, ...extra], {
  name: 'xterm-256color', cols: 120, rows: 40, cwd: home,
  env: { ...process.env, TERM: 'xterm-256color' },
});
// Prompts in the order the connector asks them, with the answer to give each.
// The local-Pi question only appears because a key is supplied.
const answers = [
  ['Configure pi-web-access', 'n'],
  ['Pi working directory', workingDirectory],
  ['Hub API key for', key],
  ['Configure this Hub for local Pi', 'n'],
];
let output = '';
proc.onData(chunk => {
  output += chunk;
  process.stdout.write(chunk);
  // Answer the oldest outstanding question once its prompt has appeared; the
  // queue advances, so a prompt echoed again later is never answered twice.
  if (answers.length && output.includes(answers[0][0])) proc.write(`${answers.shift()[1]}\r`);
});
const { exitCode } = await new Promise(resolve => proc.onExit(resolve));
fs.writeFileSync('/tmp/install-exit', String(exitCode));
fs.writeFileSync('/tmp/install-output', output);
process.exit(exitCode ?? 1);
