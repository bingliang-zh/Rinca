# Hub Fleet Gateway

The fleet device gateway is a single Go program (`cmd/hub-fleet-gateway`):
it holds the per-Hub tsnet node, the Hub WebSocket, the terminal/PTY relay,
and its own transactional self-upgrade. `enroll.sh` / `enroll.ps1` in this
directory are the device installers: they download the Hub's published
release (`/downloads/fleet-gateway/manifest.json`), verify the archive
sha256 and every member digest, and install

    ~/.hub-fleet-gateway/bin/hub-fleet-gateway   # the Go binary (per platform)
    ~/.hub-fleet-gateway/app/*.js|*.mjs          # Node Pi worker sidecar
    ~/.hub-fleet-gateway/app/pi-provider.js      # local-Pi Hub import (setup tool)

The seven `pi-*` sidecar files in this directory are product code shipped
inside `app/`: Pi itself requires them in-process, so they stay Node and are
never rewritten (spec 61). `hub-fleet-gateway run` spawns
`node app/pi-native-worker.mjs` per Pi session. The retired Node gateway
program that used to live here is gone (spec 63 hard cut); a frozen copy of
it lives in `e2e/vendor/hub-fleet-gateway-legacy/` for protocol test
doubles. See `docs/design/fleet-gateway-go-handoff.md` for the release
layout and follow-ups.

On macOS or Linux, install and enroll from a Hub with an interactive terminal:

```sh
curl -fsSL 'https://hub.example.com/fleet/enroll.sh' | bash
```

If enrollment fails before the service starts, inspect `~/.hub-fleet-gateway/enrollment.log` for the UTC time, request stage, endpoint, elapsed time and sanitized network error. `gateway.log` is the running service's log. The installed script copies retain their `connect.sh` and `connect.ps1` filenames for compatibility with existing updaters.

The installer uses `~/.hub-fleet-gateway` for Gateway files. It uses Pi from the
user's PATH, or installs a missing Pi using the normal global npm prefix; Pi
packages use their normal locations. The installer adds `pi-goal-x`,
`pi-subagents`, `pi-web-access`, `pi-presence`, and `@davidroman/pi-loop`.
Use `/loop` to schedule prompts or reminders. Enrollment creates no loops.
MCP uses Pi's built-in extension instead of an external package. For an older
installation, remove any previously installed third-party MCP package with `pi remove
npm:<package>` and ensure built-in `mcp` is enabled in `pi config`. The
installer preserves existing packages rather than removing them automatically. Restart the Gateway after changing the Pi installation.
Existing dependencies and Gateway are not upgraded
automatically; the installer prints upgrade commands. Gateway runs as a user service. The installer confirms the service has connected
to the originating Hub before returning. To restart it:

```sh
# macOS
launchctl kickstart -k gui/$(id -u)/com.rinca.fleet-gateway
# Linux
systemctl --user restart hub-fleet-gateway.service
```

The Gateway connects to every Hub over the standard WebSocket device
transport; the Hub publishes no separate UDP/QUIC device listener. See
[Spec 62](../docs/spec/62-hub-fleet-gateway-api-protocol.md#传输协议发现与连接).

Enroll or unenroll additional Hubs without changing other connections:

```sh
hub-fleet-gateway enroll https://hub.example.com
hub-fleet-gateway unenroll https://hub.example.com
```

On Windows, install and enroll with Node.js 22+ and npm from an interactive PowerShell terminal:

```powershell
irm 'https://hub.example.com/fleet/enroll.ps1' | iex
```

Windows uses `%USERPROFILE%\.hub-fleet-gateway` and a current-user logon task.
The task starts `bin\hub-fleet-gateway-tray.exe` directly, without a terminal or
administrator rights. Click the tray icon for per-Hub status, Reconnect or Exit.
Exit stops the Gateway until the task is started again or the user logs back in.
Re-run Connect once to migrate a legacy PowerShell task. The console executable
still supports foreground `run`, enrollment and upgrades. Build Windows releases
with `GOOS=windows GOARCH=amd64 sh internal/wintray/build.sh gateway.exe`
from the repository root to include both entry points. To uninstall from PowerShell, run
`& ([scriptblock]::Create((Get-Content -Raw
-LiteralPath "$env:USERPROFILE\.hub-fleet-gateway\connect.ps1"))) '--uninstall'`
as one line. To inspect errors, check `gateway.log` in the Gateway directory
or the `HubFleetGateway-<user SID>` task in Task Scheduler.

After enrollment, the standard installer asks whether to
configure local Pi (default No). To opt in when enrolling an additional Hub, use:

```sh
hub-fleet-gateway enroll https://hub.example.com --configure-pi
```

Pi setup prompts separately for your Hub API key, used for the authorized
model catalog and for Pi's
`auth.json`; enrollment itself carries only the one-time enrollment token, and
the Gateway stores only its separate device token. To
configure Pi without enrolling, run the same helper directly with Node:

```sh
node ~/.hub-fleet-gateway/app/pi-provider.js https://hub.example.com
```

It prompts for the key without echoing; it also accepts the key via stdin,
never as a command-line argument.

To unenroll this device from configured Hubs and remove the Gateway directory:

```sh
curl -fsSL 'https://hub.example.com/fleet/enroll.sh' | bash -s -- --uninstall
```

If the Hub is unreachable, uninstall using the installed copy:

```sh
bash ~/.hub-fleet-gateway/connect.sh --uninstall
```

Failed remote unenrollments are reported without blocking local cleanup. Pi,
its packages, and sessions remain installed.

## Development

# Hub Fleet Gateway: initial connection slice

For development, requires Node.js 22 and pnpm. Install dependencies from the repository root with
`pnpm install`, then run `node hub-fleet-gateway/cli.js` from the repository root.

Create `~/.hub-fleet-gateway/config.yaml`:

```yaml
hubs:
  - https://hub.example.com
default_working_directory: /home/username
```

Enroll each Hub once. For an authenticated Hub, provide the enrollment token
minted in the Fleet UI through
standard input (not a command-line argument); for an auth-off Hub use empty
standard input. On a Hub that manages a Headscale, enrollment first joins the
Hub's tailnet with the single-use tagged key the Hub issues (spec 63); a
Tailscale already logged into a different tailnet must be logged out first.
For example, in a POSIX shell:

```sh
read -rs 'ENROLL_TOKEN?Enrollment token: '; echo
printf '%s' "$ENROLL_TOKEN" | node hub-fleet-gateway/cli.js enroll https://hub.example.com
unset ENROLL_TOKEN
node hub-fleet-gateway/cli.js run
```

Send SIGHUP to reload edited configuration. Tokens are stored separately in a
user-only credentials file. Plain HTTP exposes credentials in transit; use HTTPS
except on a trusted network. Session summaries are available through `GET /api/fleet/devices/{id}/sessions`, and existing sessions can be opened and read. A Hub can request an
ephemeral Pi `get_state` probe via `POST /api/fleet/devices/{id}/pi-state`.
The probe launches Pi with `--no-session` and does not inspect existing sessions.
