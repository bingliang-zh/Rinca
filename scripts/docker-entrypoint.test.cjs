const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');

const entrypoint = resolve(__dirname, '..', 'docker-entrypoint.sh');

test('runtime Docker entrypoints are readable and executable by their runtime users', () => {
  const dockerfile = readFileSync(resolve(__dirname, '..', 'Dockerfile'), 'utf8');
  const runtimeStage = dockerfile.split('# ─── Runtime stage')[1];

  assert.match(
    dockerfile,
    /RUN chmod 755 \/usr\/local\/bin\/docker-entrypoint\.sh \/usr\/local\/bin\/docker-entrypoint-bundle\.sh/,
  );
  assert.ok(runtimeStage, 'hub-only runtime stage exists');
  assert.match(
    runtimeStage,
    /RUN chmod 755 \/usr\/local\/bin\/docker-entrypoint\.sh/,
  );
});

test('container startup does not create a redundant hub.db snapshot', (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ai-proxy-hub-entrypoint-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const source = new DatabaseSync(join(dataDir, 'hub.db'));
  source.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE marker (value TEXT NOT NULL);
    INSERT INTO marker (value) VALUES ('committed-in-wal');
  `);

  const result = spawnSync('sh', [entrypoint, 'sh', '-c', 'printf forwarded'], {
    encoding: 'utf8',
    env: { ...process.env, AI_PROXY_HUB_DATA_DIR: dataDir },
  });
  source.close();

  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stdout, 'forwarded');
  assert.equal(existsSync(join(dataDir, 'backups')), false);

  const reopened = new DatabaseSync(join(dataDir, 'hub.db'), { readOnly: true });
  try {
    assert.equal(reopened.prepare('SELECT value FROM marker').get().value, 'committed-in-wal');
    assert.equal(reopened.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  } finally {
    reopened.close();
  }
});
