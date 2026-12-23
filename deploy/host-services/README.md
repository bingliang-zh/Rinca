# Host Services (control ledger)

One small ledger per host lists what the Hardware Control panel may start
and stop, and what GPU each entry reserves. The ledger, its scripts and all
instance values are **host-owned** (like `.runtime/hardware-control/`):
they live on the machine and are never committed. This directory holds the
format they must follow: JSON Schemas in `schema/`, adjusted copies of the
examples in `templates/`, and the script contract below.

## Layout on a host

```text
~/Services/_config/host-services/     # inside the existing Services backup
  registry.json                       # the ledger: one entry per service
  services/<name>.sh                  # per-service control script (contract below)
  models/<name>.json                  # launch specs for pack-style models
  .env.d/<name>.env                   # secrets, one KEY=VALUE per line (0600)
```

`~/Services/_config` is covered by the nightly Services tar; nothing here
needs its own backup contract.

## Control script contract

Every ledger entry is controlled through one executable:

```text
services/<name>.sh start|stop|status|logs
```

- `start` — launch detached (`setsid`, new process group), write
  `<runstate>/pid` with the PGID, return 0 only once the process is up.
  `run-model.sh` is a generic implementation for pack-style models.
- `stop` — signal the whole group (`kill -TERM -PGID`), wait, then
  `kill -KILL -PGID`; return 0 when nothing is left. Stopping never fails
  for "was not running".
- `status` — print exactly one JSON object and exit 0:

  ```json
  {"name": "basalt", "state": "running", "pid": 996711, "gpu_mib": 73044, "exit": null}
  ```

  `state` ∈ `running | stopped | starting | stopping | failed`;
  `gpu_mib` is the live measured VRAM of the group (null when none);
  `exit` carries the last exit code when `state` is `failed`.
- `logs` — print the tail of the service log to stdout.

The panel acts on `status` only; it never parses stdout of start/stop.

## Budget rule (manual)

A start is offered by the panel when `gpu_mib` of the entry fits in
(total VRAM − Σ live gpu_mib of running entries). Nothing is ever evicted
automatically: the panel disables the switch, and the hover hint names the
running entries that would free enough, most generous first.

## Files

- Schema: [`schema/registry.schema.json`](schema/registry.schema.json),
  [`schema/model.schema.json`](schema/model.schema.json)
- Examples: [`templates/registry.example.json`](templates/registry.example.json),
  [`templates/model.example.json`](templates/model.example.json)
- An entry with `launch` is started through `run-model.sh` (shipped with
  the control agent); an entry with `script` names its own control script.
