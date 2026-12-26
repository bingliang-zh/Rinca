const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('release metadata keeps published notes older than the surviving Git tags', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'release-notes-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'release');
  git('tag', 'v0.18.0');
  const changelog = ['0.18.0', '0.17.0', '0.16.0'].map(version => ({ version, title: `Notes ${version}` }));
  fs.writeFileSync(path.join(cwd, 'app-metadata.json'), JSON.stringify({ changelog }));
  const result = execFileSync('python3', [path.join(__dirname, 'update-release-metadata.py')], { cwd });
  assert.deepEqual(JSON.parse(result), { version: '0.18.0', changelog });
});
