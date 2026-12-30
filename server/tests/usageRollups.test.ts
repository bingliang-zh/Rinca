import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { closeDbForTests, getDb } from '../src/db';
import { ensureRollups, rollupDaily, rollupModels, rollupOverview, scatter } from '../src/usageRollups';
import { adminOverviewStats, dailyUsageBundle, perfPoints, providerModelList } from '../src/stats';

it('preserves raw accounting and invalidates both sides of a moved request across connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-partitions-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  const db = getDb();
  const reader = new DatabaseSync(db.location()!);
  try {
    const now = Date.now();
    const scope = { days: 2, fromMs: now - 172800000, surface: 'llm' as const, apiKeyId: 'a' };
    const add = db.prepare(`INSERT INTO requests(request_id,timestamp,api_key_id,model,status,error,public_path,input_tokens,metadata)
      VALUES(?,?,?, ?,?,?, '/api/v1/responses',300000,'{"reasoning_effort":"high"}')`);
    add.run('old', scope.fromMs - 1, 'a', 'gpt-5.5', 200, null);
    add.run('edge', scope.fromMs, 'a', 'gpt-5.5', 200, null);
    add.run('other', now, 'b', 'gpt-5.5', 200, null);
    add.run('stream', now, 'a', 'gpt-5.5', 200, 'partial');
    add.run('bad', now, 'a', 'failed-only', 500, 'failed');
    ensureRollups(reader);
    expect(rollupOverview(reader)).toEqual(adminOverviewStats());
    expect(rollupDaily(reader, scope)).toEqual(dailyUsageBundle(scope));
    expect(rollupModels(reader, scope)).toEqual(providerModelList(scope));
    expect(scatter(reader, scope).points).toEqual(perfPoints(scope).points);
    add.run('new', now, 'a', 'gpt-5.5', 200, null);
    expect(rollupDaily(reader, scope).summary.requests).toBe(3);
    db.prepare("UPDATE requests SET timestamp=? WHERE request_id='new'").run(now - 259200000);
    db.exec("DELETE FROM requests WHERE request_id='stream'");
    ensureRollups(reader);
    expect(rollupDaily(reader, scope).summary).toMatchObject({ requests: 1, totalRequests: 2, successRate: 0.5 });
    expect(rollupOverview(reader).grandTotal.totalRequests).toBe(5);
  } finally {
    reader.close();
    closeDbForTests();
    delete process.env.AI_PROXY_HUB_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
