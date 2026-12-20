# Hardware Control Agent

This token-authenticated agent is separate from the read-only Hardware Monitor
agent. It is one static Go binary that selects one of the fixed mode profiles
below. It does not expose shell execution, file paths, service names, container
names, or arbitrary arguments.

## Endpoints

The agent serves one Connect contract, owned by
[`docs/spec/24-hardware-monitor.md`](../../docs/spec/24-hardware-monitor.md):

```text
POST http://127.0.0.1:8192/hub.hardware.control.v1.HardwareControlService/GetStatus
POST http://127.0.0.1:8192/hub.hardware.control.v1.HardwareControlService/SetMode
Authorization: Bearer <per-host token>
```

The Connect routes are validated by Protovalidate. Use the `mode_id` strings
below with catalog-capable agents. The legacy v1 enum remains accepted for
original modes; see [rolling upgrades](../../docs/spec/61-device-compat.md#modes-and-rolling-upgrade).

## Fixed Profiles

| Role | Mode | Fixed transition |
| --- | --- | --- |
| `rebecca` | `strata` | Stop Breeze TTS (when managed) and `comfyui`, set Strata's free-VRAM reserve to 12,288 MiB (12 GiB) for background GPU services, then restart `strata.service` and verify loaded health. Strata can use remaining VRAM. |
| `rebecca` | `basalt-comfyui` | Stop Strata for the shared upstream port, start and verify `basalt.service` with its existing configuration untouched, then start `comfyui` and managed Breeze TTS. ComfyUI sizes itself to the VRAM Basalt leaves free. |
| `rebecca` | `tensorfold` | Stop managed Breeze TTS, ComfyUI and Strata before starting and verifying TensorFold. |
| `rebecca` | `basalt` | Stop managed Breeze TTS, ComfyUI, TensorFold and Strata before starting and verifying `basalt.service` (the Strata fork, same upstream port). The engine-compat layer switches to the `basalt` profile. |
| `spark-head` | `glm` | `enable --now tensorfold-glm53.service` and `disable --now` both other Spark units; the units' systemd conflict/readiness contract coordinates both Spark ranks. |
| `spark-head` | `dsv41` | `enable --now tensorfold-dsv41.service` and `disable --now` both other Spark units (the 1017 tfv41 recipe). |
| `spark-head` | `dsv41-1214` | `enable --now tensorfold-dsv41-1214.service` and `disable --now` both other Spark units (the Mia-AiLab 1214 recipe, native 1M context). No v1 enum: older hubs render it by mode id. |

The three Spark engine units are mutually exclusive (`Conflicts=` on every
unit). Systemd service readiness and observed mode are verified.

## Install on Rebecca and Spark 2

Run the agent as the existing unprivileged `bl` account. Create a dedicated
token, environment file, state directory, and user service on each controller
host. Do not reuse the monitor-agent token.

Build the binary from the repository root for the target architecture; the
result needs no interpreter or shared library:

```bash
CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" \
  -o hardware-control-agent ./cmd/hardware-control-agent

mkdir -p ~/Services/hardware-control-agent ~/.config/systemd/user
install -m 0755 hardware-control-agent ~/Services/hardware-control-agent/
install -m 0644 hardware-control-agent.service ~/.config/systemd/user/
install -d -m 0700 ~/Services/hardware-control-agent/state
```

Create `~/.config/hardware-control-agent.env` with a unique host token:

```dotenv
HARDWARE_CONTROL_BIND=127.0.0.1
HARDWARE_CONTROL_PORT=8192
HARDWARE_CONTROL_ROLE=rebecca
HARDWARE_CONTROL_TOKEN_FILE=/home/<user>/Services/hardware-control-agent/token
HARDWARE_CONTROL_STATE_FILE=/home/<user>/Services/hardware-control-agent/state/operation.json
HARDWARE_CONTROL_STRATA_CONFIG=/home/<user>/Services/strata/strata-nvfp4-coexist.json
HARDWARE_CONTROL_ENGINE_COMPAT_COMMAND=/home/<user>/Services/engine-compat/engine-compat.sh
```

`STRATA_CONFIG_FILE` is still accepted for hosts configured before the Go
revision, so a host can be rolled back without a Hub change.

Set `HARDWARE_CONTROL_ROLE=spark-head` on Spark 2 and drop the Strata
config line. Store the token in a mode-`0600` file. Then enable the user unit:

```bash
chmod 0600 ~/.config/hardware-control-agent.env \
  ~/Services/hardware-control-agent/token
systemctl --user daemon-reload
systemctl --user enable --now hardware-control-agent.service
```

On Spark 2 only, install `spark-systemctl.sudoers` as
`/etc/sudoers.d/hardware-control-agent`, owned by root and mode `0440`, then
validate it with `visudo -cf`. Sudoers matches arguments exactly, so every verb
the agent uses needs its own entry. It allows `bl` to enable and retire exactly
the two mutually exclusive model units, which is what a switch needs: the
replaced profile is stopped, un-enabled, and confirmed inactive before the
incoming one is enabled and started, so the incoming preflight sees the freed
memory and a reboot returns the host to the selected profile. The bare `enable`
entry serves the rollback, which restores enablement without a second engine
start. Do not grant general systemctl or
Docker privileges through sudo.

### Rebecca: Hybrid-only Breeze TTS

The agent manages only the fixed system unit `breeze-tts.service`. Back up the
current binary, agent environment and Breeze unit enablement before upgrading.
Do not restart the agent while a mode switch is pending. From this directory:

```bash
sudo install -o root -g root -m 0440 rebecca-breeze-systemctl.sudoers \
  /etc/sudoers.d/hardware-control-agent-breeze.new
sudo visudo -cf /etc/sudoers.d/hardware-control-agent-breeze.new
sudo mv /etc/sudoers.d/hardware-control-agent-breeze{.new,}
sudo -n -l /usr/bin/systemctl start breeze-tts.service
sudo -n -l /usr/bin/systemctl stop breeze-tts.service
sudo systemctl disable breeze-tts.service
```

Set `HARDWARE_CONTROL_MANAGE_BREEZE_TTS=1` in the existing private agent
environment file. Install the new binary and restart the user agent. Do not run
`disable --now`: if the host is already in Hybrid, Breeze may stay running. The
agent waits for a verified engine profile at startup before reconciling Breeze;
it does not change the host's existing engine boot selection. Status exposes the
`breeze-tts` service and only reports verified Hybrid when the unit is active.
For rollback, restore the previous binary, environment, Breeze enablement and
privilege configuration from the backup; do not start Breeze in an exclusive mode.

Publishing: on the current fleet the Hub reaches each controller through the
device-compat headscale hub-link, and the controller runs embedded in the
device-compat binary (same `internal/hardwarecontrol` package; see
`docs/spec/61-device-compat.md`). A rebuilt device-compat binary is therefore
what deploys a mode change to prod — replacing only the standalone agent below
changes nothing the Hub sees. The standalone agent below plus authenticated
FRP STCP visitors (`18195` Rebecca, `18196` Spark 2 on Sailor) remain as the
retired fallback path. Never expose these ports publicly.

## Verify and Roll Back

```bash
go test ./internal/hardwarecontrol/... ./cmd/hardware-control-agent/...

# Contract and end-to-end gates: the real binary is built, run against a
# stand-in host, and its bytes validated against the shared contract and through
# the deployed Hub proxy.
pnpm --dir server exec vitest run tests/hardwareControlAgentContract.test.ts \
  tests/hardwareControlAgentHub.test.ts
```

The Admin status must report the observed fixed mode, `ready: true`, and
service states. Test each transition on Rebecca while monitoring Strata
health and the named ComfyUI container. For Spark, verify systemd reports
exactly one model unit active and that its readiness notification completed.

If a Rebecca transition fails, the agent restores the prior Strata config and
ComfyUI and managed Breeze TTS running state where possible. Inspect the observed state and agent
operation error before retrying. For Spark, select the previous mode to start
its coordinated service again; the unit's `Conflicts=` directive stops the
other model. To disable controls, stop/disable the user unit and remove its
Hub runtime target and token. Hardware telemetry and its history are
independent and remain available.

The two command paths the agent runs are fixed by the contract, not by the
caller; they are configurable only so a host with a different layout (or a test
with a stand-in host) can point them elsewhere:
`HARDWARE_CONTROL_SYSTEMCTL` (default `/usr/bin/systemctl`) and
`HARDWARE_CONTROL_DOCKER` (default `docker`). Nothing else about the profiles is
configurable.

