# Spark miner policy

Unified Pearl-miner hold/release policy for the dual DGX Spark pair
(spark-0987 head + gx10-a394 worker).

## Policy

| Event | Miner behaviour |
| --- | --- |
| DS 4.1f 1017 or 1214 engine **starts** | miner stopped on BOTH sparks, hold file owned by that engine |
| Those engines **stop** | engine-owned hold released, watchdog resumes mining |
| GLM 5.3 serving | miner runs beside it (GLM only holds during its start/stop window; its own `glm53_service.py` manages that) |
| Boot | no engine unit auto-starts; `pearl-spark-miner` + `miner-watchdog` are enabled and mine until an admin picks a mode |

## Mechanism

`/run/pearl-spark-guard/hold` is the single gate: while it exists the
watchdog/guard reports `manual_hold` and the miner stays offline.

- `hold.sh <owner-tag>` — engine unit hook (1214: called from
  `ops/systemd-run.sh`; 1017: `ExecStartPre`). Writes
  `Spark engine <tag> serving; mining intentionally stopped (owner=<tag>).`
  and stops the miner on both sparks. An existing lock (another engine
  mid-teardown, or an operator's) is never overwritten.
- `release.sh` — `ExecStopPost` on both DS units. Removes **only**
  engine-owned locks, recognised by the `owner=` marker plus the legacy
  DeepSeek/GLM recipe hold texts; releases are archived to
  `/run/pearl-spark-guard/archives/hold.released-<stamp>`. An operator lock
  always survives, so "hold the miner off" by hand still works:
  `echo 'operator: maintenance' | sudo tee /run/pearl-spark-guard/hold`.

Both scripts run as user `bl` and reach the worker over
`ssh user@worker.example.invalid` (override with `SPARK_WORKER_HOST`).

## Deployment

Install on the head spark (worker needs nothing; it is driven over ssh):

```sh
sudo install -m 755 hold.sh release.sh /usr/local/lib/spark-miner-policy/
```

Wire the hooks as shown in `units.reference.conf`, then
`sudo systemctl daemon-reload`. Verified live 2026-12-19: 1214→glm released
both holds and mining resumed; glm→1214 re-held both and the engine reached
`ready=true` with the miner down.
