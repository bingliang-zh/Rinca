# Hub Gateway

On macOS or Linux, install and pair from a Hub with an interactive terminal:

```sh
curl -fsSL 'https://hub.example.com/connect.sh' | bash
```

The installer uses `~/.hub-gateway` for Gateway files. It uses Pi from the
user's PATH, or installs a missing Pi using the normal global npm prefix; Pi
packages use their normal locations. The installer adds `pi-goal-x`,
`pi-subagents`, `pi-web-access`, and `pi-presence`; MCP uses Pi's built-in
extension instead of an external package. For an older installation, run
remove any previously installed third-party MCP package with `pi remove
npm:<package>` and ensure built-in `mcp` is enabled in `pi config`. The
installer preserves existing packages rather than removing them automatically. Restart the Gateway after changing the Pi installation.
Existing dependencies and Gateway are not upgraded
automatically; the installer prints upgrade commands. Gateway runs as a user service. The installer confirms the service has connected
to the originating Hub before returning. To restart it:

```sh
# macOS
launchctl kickstart -k gui/$(id -u)/com.ai-proxy-hub.gateway
# Linux
systemctl --user restart com.ai-proxy-hub.gateway
```

Gateway prefers WebSocket by default. To opt in to QUIC, use Node.js 24 or
newer, install or upgrade the Gateway under that Node version, and set a Hub
entry in `config.yaml` to `{ url: "https://hub.example.com", protocol: quic }`.
Restart the Gateway so the service uses the new configuration. The Hub must
advertise a reachable HTTP/3 UDP listener and present a trusted certificate for
the configured Hub hostname. On Windows, set `FLEET_QUIC_CA_FILE` (or
`NODE_EXTRA_CA_CERTS`) in the Gateway service environment to a trusted single
PEM CA. See [Spec 62](../docs/spec/62-hub-gateway-api-protocol.md#传输协议发现与连接).

Connect or disconnect additional Hubs without changing other connections:

```sh
hub-gateway connect https://hub.example.com
hub-gateway disconnect https://hub.example.com
```

On Windows, install and pair with Node.js 22+ and npm from an interactive PowerShell terminal:

```powershell
irm 'https://hub.example.com/connect.ps1' | iex
```

Windows uses `%LOCALAPPDATA%\HubGateway` and a current-user logon task. The
task starts a generated hidden launcher (`run-hidden.vbs`), so no console
window appears and closing a window cannot stop the Gateway. To
uninstall from PowerShell, run `& ([scriptblock]::Create((Get-Content -Raw
-LiteralPath "$env:LOCALAPPDATA\HubGateway\connect.ps1"))) '--uninstall'`
as one line. To inspect errors, check `gateway.log` in the Gateway directory
or the `HubGateway-<user SID>` task in Task Scheduler.

After pairing with a Hub API key, the standard installer asks whether to
configure local Pi (default No). To opt in when connecting an additional Hub, use:

```sh
hub-gateway connect https://hub.example.com --configure-pi
```

This uses the same user API key for the authorized model catalog and for Pi's
`auth.json`; the Fleet service still stores only its separate device token. To
configure Pi without pairing, run the same helper directly with Node:

```sh
node ~/.hub-gateway/app/pi-provider.js https://hub.example.com
```

It prompts for the key without echoing; it also accepts the key via stdin,
never as a command-line argument.

To unregister this device from configured Hubs and remove the Gateway directory:

```sh
curl -fsSL 'https://hub.example.com/connect.sh' | bash -s -- --uninstall
```

If the Hub is unreachable, uninstall using the installed copy:

```sh
bash ~/.hub-gateway/app/connect.sh --uninstall
```

Failed remote unregistrations are reported without blocking local cleanup. Pi,
its packages, and sessions remain installed.

## Development

# Hub Gateway: initial connection slice

For development, requires Node.js 22 and pnpm. Install dependencies from the repository root with
`pnpm install`, then run `node gateway/cli.js`.

Create `~/.hub-gateway/config.yaml`:

```yaml
hubs:
  - https://hub.example.com
default_working_directory: /home/username
```

Onboard each Hub once. For an authenticated Hub, provide the API key through
standard input (not a command-line argument); for an auth-off Hub use empty
standard input. For example, in a POSIX shell:

```sh
read -rs 'HUB_KEY?Hub API key: '; echo
printf '%s' "$HUB_KEY" | node gateway/cli.js onboard https://hub.example.com
unset HUB_KEY
node gateway/cli.js run
```

Send SIGHUP to reload edited configuration. Tokens are stored separately in a
user-only credentials file. Plain HTTP exposes credentials in transit; use HTTPS
except on a trusted network. QUIC is not included
in this slice. Session summaries are available through `GET /api/fleet/devices/{id}/sessions`, and existing sessions can be opened and read. A Hub can request an
ephemeral Pi `get_state` probe via `POST /api/fleet/devices/{id}/pi-state`.
The probe launches Pi with `--no-session` and does not inspect existing sessions.
