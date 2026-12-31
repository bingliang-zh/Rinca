import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { closeDbForTests, getDb, invalidateRequestHistory, requestHistoryEpoch } from '../src/db';
import { UsageMemory, scatter } from '../src/usageRollups';
import { adminOverviewStats, dailyUsageBundle, perfPoints, providerModelList } from '../src/stats';

it('preserves raw accounting and invalidates both sides of a moved request across connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-partitions-'));
  process.env.AI_PROXY_HUB_DATA_DIR = dir;
  const db = getDb();
  const reader = new DatabaseSync(db.location()!, { readOnly: true });
  const memory = new UsageMemory(reader);
  const overview = () => memory.read(requestHistoryEpoch(), () => memory.overview());
  const scope = { days: 2, fromMs: Date.now() - 172800000, surface: 'llm' as const, apiKeyId: 'a' };
  const daily = () => memory.read(requestHistoryEpoch(), () => memory.daily(scope));
  try {
    const now = Date.now();
    const schema = db.prepare('PRAGMA schema_version').get();
    const add = db.prepare(`INSERT INTO requests(request_id,timestamp,api_key_id,model,status,error,public_path,input_tokens,metadata)
      VALUES(?,?,?, ?,?,?, '/api/v1/responses',300000,'{"reasoning_effort":"high"}')`);
    add.run('old', scope.fromMs - 1, 'a', 'gpt-5.5', 200, null);
    add.run('edge', scope.fromMs, 'a', 'gpt-5.5', 200, null);
    add.run('other', now, 'b', 'gpt-5.5', 200, null);
    add.run('stream', now, 'a', 'gpt-5.5', 200, 'partial');
    add.run('bad', now, 'a', 'failed-only', 500, 'failed');
    expect(overview()).toEqual(adminOverviewStats());
    expect(daily()).toEqual(dailyUsageBundle(scope));
    expect(memory.read(requestHistoryEpoch(), () => memory.models(scope))).toEqual(providerModelList(scope));
    expect(scatter(reader, scope).points).toEqual(perfPoints(scope).points);
    add.run('new', now, 'a', 'gpt-5.5', 200, null);
    expect(daily().summary.requests).toBe(3);
    expect(overview().grandTotal.requests).toBe(5);
    const tiny = new UsageMemory(reader, 1);
    expect(tiny.read('initial', () => tiny.overview())).toEqual(overview());
    expect(tiny.bytes).toBe(0);
    const external = new DatabaseSync(db.location()!);
    try {
      external.prepare("UPDATE requests SET timestamp=? WHERE request_id='new'").run(now - 259200000);
    } finally { external.close(); }
    expect(daily().summary.requests).toBe(2);
    db.exec("DELETE FROM requests WHERE request_id='stream'");
    invalidateRequestHistory();
    expect(daily().summary).toMatchObject({ requests: 1, totalRequests: 2, successRate: 0.5 });
    expect(overview().grandTotal.totalRequests).toBe(5);
    expect(db.prepare('PRAGMA schema_version').get()).toEqual(schema);
  } finally {
    reader.close();
    closeDbForTests();
    delete process.env.AI_PROXY_HUB_DATA_DIR;
    rmSync(dir, { recursive: true, force: true });
  }
});
