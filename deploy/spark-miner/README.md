# Spark Pearl miner — watchdog & miner configuration

Running configuration snapshot of the Pearl (PRL) eco miners on the two DGX
Sparks that also serve GLM 5.3 Flash (TensorFold TP2) for ai-proxy-hub:

- `spark2/` — head (`spark-0987`, GLM rank 0, engine-compat proxy on `:8888`)
- `spark/` — worker (`gx10-a394`, GLM rank 1)

Both hosts are inference-first: the miner yields the GPU whenever inference
is active, and resumes after continuous idle. Since the December 2026 fix the
**only coexistence signal is GPU occupancy** (`nvidia-smi pmon` → foreign
processes with SM time → `foreign_gpu_activity` → guard busy → miner pause).
Neither host probes an inference health URL anymore; all `urlopen`/
fail-open/`health_url` logic was removed from `tensorfold_guard.py`.
(`spark*/miner/miner.json` and `guard.env` still carry a now-unused
`health_url` / `TF_HEALTH_URL` remnant; `miner.json` now carries an explicit
`telemetry_policy: fail-open` on both hosts.)

## Layout

- `spark*/watchdog/` — files of `/home/bl/Services/miner-watchdog/`
  (`miner-watchdog.service`): `spark_guard.py` (GPU occupancy monitor +
  safety/metrics server on `127.0.0.1:4079`), `tensorfold_guard.py` (memory /
  PSI / swap telemetry, manual-hold gate + status writer; the memory / PSI /
  swap *gates* were removed — the native miner binary owns memory safety
  through its built-in MemAvailable guard), `miner_config.py`
  (private JSON config loader/validator).
- `spark*/miner/` — files of `/home/bl/Services/pearl-miner/`
  (`pearl-spark-miner.service`): `spark_runtime.py` (launch/check/arm wrapper),
  `miner.json` (runtime config; no wallet — the wallet lives in the host-only
  `config.toml`), `guard.env`, plus the legacy `tensorfold_guard.py` /
  `miner_config.py` copies kept in sync with `watchdog/`.
- `spark*/units.txt` — the two systemd unit files as installed.
- `spark2/watchdog/gpu-capability.json` — host-pinned GPU UUID + driver;
  hardware identity, do not reuse verbatim on another machine.

`spark2/watchdog/*` and `spark/watchdog/*` are byte-identical except
`miner_config.py`: only the spark variant dropped the mandatory `health_url`
validation. `spark_guard.py` (with the December GB10 tolerance fixes: skip
malformed pmon rows instead of discarding the sample, 10 s failure grace,
`MAX_AGE=12`) is identical on both hosts.

## December 2026 sync (this branch)

- `tensorfold_guard.py` (both hosts): removed the memory / PSI / swap gates
  from `decision()`. The guard previously forced `memory_low` below
  `11 * GIB / 4` available, `memory_pressure` above PSI `some avg10 = 1.0`,
  and `swap_activity` on recent swap-out — with a large LLM (TensorFold/GLM)
  resident on both hosts this repeatedly released the worker and kept the
  miner parked at `state: stopped` even while the GPU sat idle. Memory /
  PSI / swap are still sampled and reported as telemetry only; the guard
  now returns busy solely for `manual_hold` and (via `spark_guard.py`) the
  GPU-occupancy monitor. Memory safety is delegated to the native miner
  binary's built-in MemAvailable guard (`tensorfold-guarded-v1`).
  Deployed and verified live on both hosts: miner back to `mining on pool 1`,
  worker `hashing`; watchdog restarted clean.
- `spark_guard.py` (both hosts): `parse_pmon()` now treats a well-formed pmon
  sample whose SM columns are all `-` as a valid **idle** observation instead
  of raising `No parsable pmon rows observed`. On GB10 the driver reports `-`
  for every process while the GPU is fully idle, so the old hard failure put
  the guard into `gpu_monitor_stale` (fail-closed) whenever the miner was not
  itself mining: a yield deadlock — the miner only resumes when telemetry is
  numeric, but telemetry is only numeric while the miner runs. Rows now count
  as well-formed when the pid parses and the type column is `C/G/C+/G+`; the
  sample only raises when no such row exists, keeping fail-closed for real
  nvidia-smi failures. Verified live: guard returns `idle` around inference
  bursts and the miner yields/resumes correctly on both hosts.
- spark config synced from spark2: `miner.json` gains `health_url` and
  `telemetry_policy: fail-open` (+ trailing newline), `miner_config.py` gains
  the telemetry-policy / health-url validation, `guard.env` gains
  `TF_HEALTH_URL`.
- Both hosts upgraded to driver 580.196.07 / kernel 7.0.0-1027-nvidia
  (spark was on 580.159.03, which was where the idle-pmon `-` behaviour was
  first observed; the guard fix is kept regardless of driver version).

## Deploy

Copy files back to the same paths on the matching host (keep `miner.json` at
`0600`, owned by `bl`), then:

```sh
sudo systemctl daemon-reload
sudo systemctl restart miner-watchdog.service pearl-spark-miner.service
# re-arm mining after a restart:
XDG_CONFIG_HOME=$HOME/Services/pearl-miner/config \
XDG_STATE_HOME=$HOME/Services/pearl-miner/state \
XDG_RUNTIME_DIR=/run/pearl-spark-miner \
  $HOME/Services/pearl-miner/bin/spark-pearl-miner start
```

## Verify

```sh
curl -s http://127.0.0.1:4079/status   # expect busy:false; gpu_monitor idle
spark-pearl-miner status               # expect state: mining after 30 s idle
```

Rollback backups from the December fix exist on-host as `*.bak.20261215T0100`
and `spark_guard.py.bak.pmon-idlefix-*`.
Historical ops docs: `~/Services/glm53-runtime/SERVICE-RUNBOOK.md` (spark2).
