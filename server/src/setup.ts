import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { hashPassword } from './security';

const DATA_DIR = path.join(__dirname, '..', 'data');
const CREDENTIALS_PATH = path.join(DATA_DIR, 'credentials.json');
function ask(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve) => rl.question(question, resolve));
}

function askHidden(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const stdin = process.stdin;

    // Try to enable raw mode (suppresses echo); falls back gracefully on Windows/CI
    let rawModeEnabled = false;
    try {
      stdin.setRawMode(true);
      rawModeEnabled = true;
    } catch (_) {
      // Not a TTY or platform doesn't support raw mode (e.g. Git Bash on Windows)
      // Fall back to readline without echo suppression
    }

    if (!rawModeEnabled) {
      // Fallback: use readline (password will be visible, warn the user)
      const rl = readline.createInterface({ input: stdin, output: process.stdout });
      process.stdout.write('(warning: terminal does not support hidden input)\n' + prompt);
      rl.question('', (answer) => {
        rl.close();
        resolve(answer);
      });
      return;
    }

    stdin.resume();
    let input = '';
    const onData = (ch: Buffer) => {
      const c = ch.toString();
      if (c === '\n' || c === '\r') {
        try { stdin.setRawMode(false); } catch (_) {}
        stdin.removeListener('data', onData);
        stdin.pause();
        process.stdout.write('\n');
        resolve(input);
      } else if (c === '\u007f' || c === '\b') {
        // backspace
        input = input.slice(0, -1);
      } else if (c === '\u0003') {
        // Ctrl+C
        process.stdout.write('\n');
        process.exit(1);
      } else {
        input += c;
      }
    };
    stdin.on('data', onData);
  });
}

async function adminCredentials(): Promise<{ adminUsername: string; adminPasswordHash: string }> {
  console.log('\n=== Admin Credentials ===\n');

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const username = (await ask(rl, 'Admin username (default: admin): ')).trim() || 'admin';
  rl.close();

  let hash = '';
  while (true) {
    const pw1 = await askHidden('Admin password: ');
    const pw2 = await askHidden('Confirm password: ');
    if (pw1 === pw2) {
      hash = hashPassword(pw1);
      break;
    }
    console.log('Passwords do not match. Try again.');
  }

  return { adminUsername: username, adminPasswordHash: hash };
}

async function main() {
  const { adminUsername, adminPasswordHash } = await adminCredentials();

  let previous: Record<string, unknown> = {};
  try {
    previous = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')) as Record<string, unknown>;
  } catch {
    // First-time setup has no existing credentials to preserve.
  }

  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(
    CREDENTIALS_PATH,
    JSON.stringify({
      ...previous,
      githubToken: typeof previous.githubToken === 'string' ? previous.githubToken : '',
      copilotPlan: typeof previous.copilotPlan === 'string' ? previous.copilotPlan : '',
      setupAt: new Date().toISOString(),
      adminUsername,
      adminPasswordHash,
    }, null, 2),
    { mode: 0o600 }
  );

  console.log(`\nCredentials saved to ${CREDENTIALS_PATH}`);
  console.log('Start the proxy, then connect GitHub Copilot from the Admin dashboard.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
