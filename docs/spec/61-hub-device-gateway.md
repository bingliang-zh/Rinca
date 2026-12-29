# Hub Device Gateway

Status: role boundaries, installer flow, command surface, and service management
agreed; detailed interfaces and behavior are pending design.
Fleet device enrollment and the device token are defined in
[unified device enrollment](63-unified-device-enrollment.md): enrollment uses
a Hub-minted one-time enrollment token instead of a Hub API key from the
device; on auth-on Hubs the Gateway joins the Hub's Headscale with its own
embedded per-Hub tailnet node and dials only the Hub's tailnet address after
enrollment, while auth-off Hubs run zero tailnet (63). The binary is renamed
`hub-fleet-gateway` → `hub-fleet-gateway` with
`~/.hub-fleet-gateway/` state as a hard cut (63). The Gateway is a single Go
program; Pi itself remains a Node application run through an unchanged Node
worker sidecar, so Node is a prerequisite for Pi, not for the Gateway (63).
This is a target design, not a description of the current implementation.

```text
                  Hub: matrix ──┐
                  Hub: prod ────┤
               Hub: preview ────┼── Hub Device Gateway ── Pi Agent
                 Hub: debug ────┘                           │
                                                           └── model providers
```

## Hub

- Provides the user interface and a device API for device connections, access
  control, and request/event forwarding. The device API is part of the Hub
  server, not a separate device-side Gateway.
- Can provide model services and be configured as a Pi provider, but Pi does
  not have to use it.

## Device control and model access

```text
Device control: Hub device API <-> hub-fleet-gateway <-> Pi Agent
Model access:   Pi Agent <-> selected provider's standard model APIs
                              (which may be a Hub)
```

When Pi uses a Hub as its provider, a provider extension runs in Pi on the
device and discovers models through the Hub's standard model API. It is
configured for one Hub at a time; a user can switch it to another Hub. Pi
accesses the selected Hub's inference APIs directly. The extension is not installed on the Hub.
The Hub device API does not supply a separate Pi model catalog, issue device-specific inference capabilities, or proxy inference
through device-runtime-specific endpoints. Retire the existing specialized
runtime-model and inference endpoints as part of the migration; retain the Hub's
standard model APIs. Device connection authentication and provider API
credentials remain separate concerns.

## Hub Device Gateway

The device-side component and its command entry point are temporarily named
`hub-fleet-gateway`. Hub-side device API and routing remain part of the Hub server;
they are not the device-side Gateway.

- Runs on the device and connects one Pi Agent to one or more Hubs. A single
  Gateway configuration supports multiple independently configured Hubs, such as
  matrix, prod, preview, and debug.
- Acts as a Pi client through Pi-supported interfaces. It can manage Pi sessions
  and interact with them: list, inspect, create, switch, and delete sessions;
  send messages; and receive conversation, tool, and execution events. It can
  initiate or control tool-related operations where Pi supports them.
- Exposes these capabilities to connected Hubs and can operate Pi directly; Pi
  owns and executes the sessions and tools. The Gateway does not create a
  parallel session system or replace Pi's provider, model, or plugin management.
  The concrete interface and the limits of each operation remain to be verified.
- Provides commands to configure or switch the single Hub provider in Pi at the
  user's request. A Gateway may connect to multiple Hubs independently of which
  Hub Pi uses for models; a connection does not require Pi to use that Hub for
  inference.

## Pi Agent

- Executes tasks and owns its provider, model, plugin, and session configuration
  and data.
- Chooses models from its own configured providers. The Hub provider targets
  one Hub at a time; other providers remain available. Hub and Gateway do not
  force a model source.

## Session runtime and restoration

For local development, `pnpm dev` starts a loopback-only debug Hub,
app, admin UI, Storybook, and a separate Gateway directly from the current repository.
The Hub and Gateway use persistent, isolated data under `.runtime/debug`;
each Hub port has separate data. The Gateway automatically enrolls with the debug
Hub (loopback debug runs auth-off, so enrollment is tokenless) and uses the user's Pi.
Hub and Gateway source changes restart their respective debug processes;
Vite hot-reloads the web clients and Storybook, and generated contracts are watched.
Stopping the command stops its processes. Ports may be overridden, and a port
conflict fails without stopping an existing service. Gateway restarts close
its temporary Pi processes; persisted Pi sessions remain available.

The Gateway starts a Pi SDK worker with the native interactive terminal on demand for a session. Multiple Hub
components viewing that Gateway-controlled session reuse the same process;
different sessions can use separate Pi processes. Closing all viewers does not
stop the process. On normal Gateway shutdown or restart, stop Pi processes it
started; independently started terminal Pi processes are unaffected. Handling
unexpected Gateway crashes and residual processes remains to be designed.

Fleet and terminal Pi (including over SSH) resume the same persisted session
as native Pi would. After an external turn, an idle worker refreshes open
Chat views and resumes before accepting a new turn. External title updates
(`session_info` only) refresh the session name without resuming extensions
or moving an unsaved tree selection. Pi owns the active path:
`/tree` stays in the same file; `/fork` creates a separate session. Unsaved
navigation and simultaneous writers are not synchronized. Do not interrupt
an active turn or start a new one on stale context if resume fails. When a
persisted worker exits, reopen it on the next Chat subscription, snapshot or
fresh terminal read, and keep existing Chat subscriptions receiving changes.

Hub stores workspace and layout. A Gateway disconnection does not delete the
device, workspace, or layout; Fleet shows the device as disconnected. When a client reconnects, Hub restores them,
uses the session reference to request current messages, execution state and
pending queue from the Gateway, sends the state to the client, and resumes
forwarding subsequent events. The Gateway obtains or tracks the state of its Pi
session. While the pane is retrieving or restoring session state, show a
`Loading` state as a translucent overlay over the existing pane content, so
chat and history remain visible beneath it; show `Disconnected` only once the device is known to be
unavailable, not while connection status is still being determined. When a
device disconnects, an already-loaded pane may retain its displayed content;
after page refresh or reopening, session content is not guaranteed to be
available offline because Hub does not store a separate copy. For Chat, establish the event subscription before considering a snapshot live:
once the Gateway confirms the subscription, fetch a fresh snapshot. If change
events arrive while it is in flight, schedule another refresh without blocking
the pane indefinitely during continuous activity. Retain newer pushed UI
state over an older in-flight snapshot. A lost stream makes the pane
unavailable until a new subscription and its fresh snapshot have completed;
keep the previous transcript and unsent input visible, disable session actions,
and indicate reconnection without reflowing the pane. The [Fleet browser transport](62-hub-fleet-gateway-api-protocol.md#fleet-browser-transport)
owns connection retry, logical subscriptions, and TUI replay; a TUI-only pane
does not keep a redundant Chat subscription open. If a
connection breaks after a request was sent but before its outcome is known, do
not automatically resend it: the operation may already have executed. After
reconnection, query the latest session state; if the outcome still cannot be
determined, report it as unknown rather than claiming success or failure. Keep that
warning visible after a successful refresh until the user initiates another
action; never automatically replay a prompt or terminal input.

## Unavailable device components

Removing a device from Hub preserves its workspaces and layouts. Components
bound to the removed or disconnected device remain in place, display
`Disconnected`, and use the same disabled behavior. Reconnection restores the
component when its device and session are available again. Enrollment after a
device was removed creates a new device; it does not automatically rebind old
components. Users may close and recreate a pane, or use the disconnected
page to navigate to Devices and open a session there. No dedicated rebind
workflow is required.

A disabled component remains visible; it must not execute or queue unavailable
actions by pointer, keyboard, shortcut, or programmatic submission. Show the
disabled state and its reason accessibly, retain existing content and unsent
input, and do not present stale content as live. Pane split, close, and drag
remain available. View switching, history navigation, mode, filter, composer,
and device/session actions are disabled, matching the existing pane behavior in
`64-agent-workspace-views.md`. Apply this same rule for other disabled component
states, unless a spec explicitly defines a different exception.

The disconnected page provides an enabled link to the Devices view. Following
the link navigates the same pane to Devices and clears that pane's navigation
history; the normal view-switching dropdown remains disabled.

Provide a Storybook story for the production workspace component in the
`Disconnected` state, using the actual disabled behavior rather than a static
mock. It must demonstrate retained content and input, disabled component
actions, the available pane split, close, and drag controls, and the Devices
link clearing pane history. Include a `Loading` story using the production
component to distinguish loading from disconnected.

## Hub-Fleet-Gateway session messages

The Gateway uses the installed Pi SDK for session state and execution, and
hosts Pi's native interactive UI in a pseudo-terminal for commands and dialogs.
The Hub-Fleet-Gateway protocol transports session operations and terminal data; Pi's
RPC mode is not used.

### Worker process launch and PTY contract

The Go Gateway launches the Node Pi worker sidecar and is responsible for its
pseudo-terminal. Validated on Windows 11 26H2 with Go 1.27, Pi 1.8.0 and the
current node-pty beta as control group (2026-07 experiment, all items green
against the Charmbracelet ConPTY library):

- Interactive TUI workers always run on a PTY: a standard Unix pty on
  macOS/Linux, and ConPTY (`github.com/charmbracelet/x/conpty`, with
  `golang.org/x/sys` for process handles) on Windows 10 1809+. ConPTY receives the full
  command line, with Node as argv[0] and the worker script as argv[1]. ConPTY output
  is re-synthesized (reset sequences normalized, extra mode/title sequences
  injected), so neither Gateway nor browser may byte-match terminal output
  against a raw child stream; recovery relies on the protocol's own
  sequencing.
- Non-interactive auxiliary Pi operations (`pi -p`, version and help probes,
  and an RPC-mode pipe if an operation chooses to use it) run through plain
  `os/exec` pipes with no PTY at all — verified reachable without any
  console, including a full RPC round-trip. This is the launch boundary, not
  a second session channel: managed Pi sessions still run as worker processes
  per the protocol above, and the Hub–Gateway protocol remains the only
  session plane.
- Windows never spawns the `pi` `.cmd` wrapper and never wraps the child in
  `cmd.exe /c` (`CreateProcess` cannot execute `.cmd`, and the wrapper
  invites path-quoting damage and the `Terminate batch job (Y/N)?` prompt).
  The Gateway resolves the real `node.exe` and the Pi bundle entry from the
  user's Pi installation and starts the pair directly.
- Termination order is normative: send the application-level control first
  (an interrupt sequence, or the idle-exit double Ctrl+C cadence), wait on
  the process with a timeout, allow a short buffer so the pseudo-terminal
  flushes trailing bytes, then close the PTY, and only as a last resort
  force-kill the child. Closing the PTY unblocks a pending read with an
  invalid-handle error on Windows; that error is the normal end-of-stream
  signal, not a failure. A process still running after the timeout is
  force-killed so no orphan worker survives its session.
- A Pi session file is written only once a real turn is persisted; an
  empty interactive start-and-exit leaves no session. Session-file discovery
  follows Pi's own session directory layout and never hardcodes a path
  dialect beyond Pi's published layout. Gateway capabilities such as listing persisted sessions
use dedicated operations. Hub queries the Gateway
for the session list when needed; Pi local data is the source of truth, and Hub
does not maintain a separate copy of session contents. Version compatibility,
transport framing, and the exact supplemental interfaces remain to be designed.

When implementing session deletion, check whether the latest Pi SDK provides a
public deletion API and use it when supported and compatible with the installed
Pi. If not, follow the latest Pi deletion behavior rather than inventing a
separate deletion policy. Keep version compatibility and deletion safety under
review during implementation.

Before deleting a session, stop the Pi process for that session if it was
started by the Gateway. Do not stop independently launched Pi processes. An
independent process may still be using or writing the session; presence is
best-effort and does not guarantee exclusive access.

## Pi version compatibility

The Gateway checks the installed Pi package identity, SDK entry point,
and required SDK capabilities, and clearly reports an incompatible
installation. It does not gate compatibility by the package's version number.
The Gateway does not upgrade the user's Pi without their request. Changes to
the required SDK capabilities must be covered by focused compatibility tests.

## Pi session presence

Use the existing `pi-presence` extension as a best-effort indication that a Pi
process has a session open. The Gateway tracks Pi processes it started through
its SDK workers and reads presence snapshots (for example, using `pi-presence-watch`)
for other reported activity; the Hub may show that a running Pi was detected. Presence does not attach to or control a
separate Pi process.

Presence is advisory only. An `idle` process is still running and waiting for
input; a reader-derived `dormant` status indicates the reported process is no
longer alive. Missing, unreadable, stale, or unsupported presence data must not
be interpreted as proof that a session is unused. A session ID has one presence
file, so simultaneous instances can overwrite each other's records; do not infer
an exact instance count or confidently classify a process as terminal or RPC.
The Gateway still permits opening a session independently in both Pi and the
Gateway. Presence is not a lock, and separate Pi processes do not synchronize
in-memory conversation state. Cross-platform and installed-Pi compatibility
must be verified; unavailable presence degrades to unknown without blocking use.

## Hub session input and queue

Hub follows Pi's message delivery behavior for a Gateway-controlled session:

- In Fleet Chat, ordinary input submitted with `Enter` has the same Pi
  delivery semantics as `Enter` in the native TUI. When idle, it starts a
  turn; while working, it joins Pi's native steering queue for the next
  eligible delivery point, including when the turn started in the TUI.
- `Alt+Enter` sends a follow-up, to be handled after Pi finishes the current
  work. On macOS, Alt is the Option key (`Option+Enter`).
- The session input does not show Send or Stop buttons. `Esc` requests that Pi
  stop the current task, matching Pi's terminal interaction. Mobile interactions
  for sending a follow-up and stopping a task remain to be designed.
- Show pending messages above the input, labeled `Steering` or `Follow-up`.
  Remove each from the pending display when Pi no longer reports it as queued;
  show processed messages in the normal conversation.
- Components viewing the same Gateway-controlled Pi session share its queue.
  Forward Pi queue updates to viewers; Pi remains authoritative for queue
  behavior. The session snapshot restores the current pending messages after
  switching views or reconnecting.

Pi's queue update events carry the current steering and follow-up queues. Do not
claim a message was processed merely because Pi accepted it for queuing. Editing
or deleting individual queued messages is not specified yet.

## Commands and configuration

The first command surface is:

```text
hub-fleet-gateway status                Show Gateway version, service state, and connected Hubs
hub-fleet-gateway doctor                Run diagnostics
hub-fleet-gateway start                 Start the Gateway service
hub-fleet-gateway stop                  Stop the Gateway service
hub-fleet-gateway restart               Restart the Gateway service
hub-fleet-gateway upgrade [--origin URL] Upgrade Gateway from a Hub
hub-fleet-gateway reload                Reload Gateway configuration
hub-fleet-gateway logs                  Show Gateway logs
hub-fleet-gateway hub list              List configured Hubs
hub-fleet-gateway hub add               Add a Hub
hub-fleet-gateway hub remove            Remove a Hub
hub-fleet-gateway pi provider list      List Pi providers
hub-fleet-gateway pi provider set       Configure or switch the Hub provider and use it
hub-fleet-gateway pi provider remove    Remove a Pi provider configuration
hub-fleet-gateway --help                Show help
```

The Gateway has no package version: its identity is the layout revision
([spec 62](62-hub-fleet-gateway-api-protocol.md#gateway-revision-reporting)), and an
upgrade always aligns the installed files with what a Hub serves. `hub-fleet-gateway status` therefore
shows only whether the user service is running and its connected Hub URLs. A stale or unreadable
connection report is shown as unavailable, not as an empty list. Color only the
service state for interactive terminals; output plain text when redirected, when
`NO_COLOR` is set, or when `TERM` is `dumb`.

Gateway configuration is stored in `~/.hub-fleet-gateway/config.yaml`. The top-level
`hubs` field is a list of Hub URLs or objects; users can comment out an entry
to omit it. A URL uses protocol negotiation; an object explicitly selects a
protocol. `default_working_directory` is the working directory for all new Pi
sessions created through the Gateway. Session creation does not accept a
separate working directory. This setting does not restrict listing or operating
other Pi sessions on the device. If the configured directory does not exist,
the Gateway creates it before starting a new session; if creation fails, session
creation fails without falling back to another directory:

```yaml
hubs:
  - https://ai.matrix.example.invalid  # matrix
  - url: https://ai.example.com  # prod
    protocol: websocket
  - https://preview.example.com # preview
  # - http://localhost:4000     # debug

default_working_directory: "/home/username"  # Example on Linux
```

Comments are for users, not Hub names or identifiers. Hub management commands
use URLs to identify Hubs and preserve existing comments when updating the
file. Store `default_working_directory` as an absolute path in the device
platform's native path format. The installer expands `~` to the home directory
of the user whose Pi environment the Gateway uses before saving it. Users may
edit the file directly. Manual edits take effect on
`hub-fleet-gateway reload`; invalid configuration fails the reload with an error and
leaves the previous valid configuration in use. A successful reload adjusts
only changed Hub connections; unchanged connections and running Pi sessions
are not interrupted.

## Process management

The installer registers and starts a user-level launchd service on macOS or
systemd user service on Linux, as the installing user. The service uses the
user's Pi configuration and sessions. Its platform registration file and a global `hub-fleet-gateway` command launcher may
be stored outside `~/.hub-fleet-gateway`; Pi and its extensions use their normal
installation locations. The launcher — the Gateway's own executable, not an npm
shim — is installed in `~/.local/bin` (created when needed) without elevation,
without replacing another command, and removed on uninstall only if it points to
the Gateway. On success the installer prints `hub-fleet-gateway -h` and
common service commands. The launcher offers help, status,
start, stop, restart, logs, enroll, unenroll, and uninstall. The installer succeeds only after the
service is running and its live connection to the originating Hub is confirmed.
It reports a bounded failure otherwise. Reinstallation follows the same enrollment
rules as `hub-fleet-gateway enroll`. If the installed Gateway does not support these
rules, require an explicit upgrade before prompting for an enrollment token. Uninstall stops
and removes the service registration before unregistering the device and
removing `~/.hub-fleet-gateway`.

## Pluggable Hub-Fleet-Gateway transport

The Hub-Fleet-Gateway transport is WebSocket over TCP. The Hub does not open
a separate UDP/QUIC device listener. The local Pi SDK and terminal are
independent of the device transport. Browser HTTP/3, where enabled, belongs
to the public HTTPS edge and is not a device transport.

The Hub configures which transports it permits and exposes an authenticated
protocol discovery interface. First-time enrollment happens before discovery
and redeems the Hub-minted enrollment token for a device token (or requires
no token when Hub auth is off). The Gateway then authenticates discovery using
that device token, both
on the first connection and later connections. For a Hub configured as a
URL string, the Gateway selects the mutually supported WebSocket transport.
A Hub entry may instead be an object
with `url` and `protocol`, selecting that transport explicitly for that Hub; the
Gateway checks it against the Hub's allowed transports. If the selected
transport is not permitted or its connection fails, report the failure; do not
try another transport as a fallback during that attempt. Existing per-Hub retry
behavior still applies. The protocol tags, discovery result, certificate
identity and deployment requirements are owned by
[spec 62](62-hub-fleet-gateway-api-protocol.md#传输协议发现与连接).

## Connecting to a Hub

The Gateway connects to all configured Hubs concurrently. Each connection is
independent: a failure or disconnection does not affect the others. All
connected Hubs have equal access to view and operate all Pi sessions; there is
no per-Hub session permission restriction: enrollment grants full trust. Concurrent
requests from different Hubs for the same session go to its shared Pi process;
Pi handles Steering and Follow-up without additional Hub priority or
preemption. This includes sensitive session
content and Pi tool capabilities, so configured Hubs must be trusted.

Reconnect indefinitely using per-Hub Fibonacci backoff, starting at 1 second
and capped at 120 seconds, with jitter that never exceeds the cap. Reset the
backoff on successful connection. On device-token authentication failure, write
the failure to the Gateway log without exposing credentials and keep retrying
under the same policy. Do not require an interactive re-enrollment prompt. A reload
or Gateway restart triggers an immediate connection attempt using the current
valid configuration; shutdown stops retries. An authentication 401 from an
otherwise healthy Hub connection is authoritative credential invalidation, not
a transient failure: the Gateway then removes that Hub's stored device token,
stops dialing it, and logs one plain-language hint to enroll again from the
Hub (63); other Hub pairings are unaffected, and the URL stays configured so
`hub-fleet-gateway enroll` can re-pair directly.

On first connection, the user supplies the enrollment token minted in the
Fleet UI, or no token for an auth-off Hub. The Gateway obtains a device
connection token specific to that Hub and uses it for subsequent connections;
on an auth-on Hub the redeem response also carries the Hub's tailnet dial
address, which the Gateway stores beside the token and uses for every later
device request (63). It does not retain the enrollment token or store a device
ID; any device ID remains the Hub's responsibility.
On first enrollment, the Gateway sends the system hostname as the initial device
display name. The user can rename the device in the Hub Fleet UI; the Hub stores
the name in its own database. A later Gateway connection must not overwrite a
name edited in the Hub. Different Hubs manage their display names independently;
the name is not a Gateway configuration field or device ID, and renaming it
does not change the system hostname.

Store each Hub's device token by Hub URL in `~/.hub-fleet-gateway/credentials.yaml`,
separate from the user-editable Hub URL list. Restrict credential file access to
the current user (including a user-only ACL on Windows). Do not print tokens or
include them in logs. Device tokens are not Pi provider credentials. Commenting
out a Hub URL pauses its connection while retaining its local device token.
Interactive installation and `hub-fleet-gateway enroll <url>` use the same
enrollment rules; on an auth-on Hub, enrollment runs tailnet admission with
the Hub-assigned per-owner tag (63) and the join happens in the Gateway's
embedded per-Hub tailnet node — the host's Tailscale client is neither
required nor touched. A non-empty
enrollment token explicitly requests a new enrollment for that Hub.
With an empty token, validate any saved device token using transport discovery;
reuse it if accepted and attempt tokenless enrollment for an auth-off Hub if it
is absent or returns 401. Other discovery errors stop without re-enrolling.
Replace the saved token
atomically only after successful enrollment; a failed request must leave the
previous token intact. Other Hub credentials are unchanged. The enroll
command adds the URL and reloads the running Gateway. It confirms the target
Hub connection before reporting success; if disconnected or the service is stopped, it reports that
the configuration was saved without claiming connection. `hub-fleet-gateway unenroll <url>` requests
unenrollment, removes only that URL and its credential, and reloads the
Gateway. If the Hub is unreachable or rejects unenrollment, report the failure
and complete local removal. Neither command affects other Hub connections.
Unenroll and ordinary enroll leave Pi provider credentials untouched. When
the Gateway is stopped the change applies on start.

Deleting a device in Hub revokes its device token on that Hub and disconnects
the device. It does not affect the Gateway's connections to other Hubs or Pi
provider credentials. On the next authentication attempt the authoritative 401
retires the local credential for that Hub as above (63). To reconnect a
deleted device, the user must enroll it again with a fresh
enrollment token and obtain a new device token.

An auth-off Hub does not authenticate the initial enrollment; a later device
token does not make that initial enrollment authenticated. An auth-off Hub
runs zero tailnet: the Gateway never creates a tailnet node and every request
uses the configured LAN URL. HTTP also exposes
credentials
to observers on the network, so auth-off HTTP is appropriate only on a trusted
network.

## Optional local Pi provider setup

The Fleet Connect dialog offers one enrollment command per shell: the root
`/fleet/enroll.sh` script in macOS/Linux terminals and `/fleet/enroll.ps1` in Windows
PowerShell. `/connect.{sh,ps1}` and `/fleet-enroll.{sh,ps1}` remain compatible aliases.
There is no standalone Pi-only switch in either installer.

After successful interactive enrollment, the standard
installer asks whether to configure local Pi; pressing Enter selects No.
An installed Gateway also offers `hub-fleet-gateway enroll <url> --configure-pi`
after its normal connection check. Both invoke the same Pi setup step built
into the Gateway binary, and
prompt separately for the user's Hub API key, which
now serves only Pi model access (enrollment itself carries an enrollment
token, 63). The key travels
via stdin, not arguments or environment variables. A blank key skips
Pi setup; device tokens never authorize the
model catalog. The helper can also run directly with a Hub URL and a key on
stdin or securely prompted in the terminal, without enrollment. HTTP is supported on trusted networks and must warn
before sending the key.

The helper imports the authorized `/api/v1/models` rows into the Pi agent
configuration (`PI_CODING_AGENT_DIR` or `~/.pi/agent`). For each Hub provider
and model ID, the helper selects one advertised native endpoint, in this order:
Responses, Messages, Chat Completions. This applies across duplicate catalog
rows; the same model ID on different providers remains independently selectable.
Each selected model is listed under its existing `<provider>-responses`,
`<provider>-messages`, or `<provider>-chat` Pi provider, with that endpoint's
provider-scoped URL and thinking capabilities. A refresh removes old managed
model duplicates and drops any managed protocol groups and credentials that are
no longer needed. Only `auth.json` receives the user key. On macOS/Linux, it and its backups use
user-only permissions. On Windows, they inherit the Pi directory’s ACL; use
a private directory if overriding `PI_CODING_AGENT_DIR`. A secret-free
ownership manifest identifies managed entries, including entries written by the
existing standalone importer. Refreshes preserve unrelated configuration and
refuse conflicts with unmanaged entries. Switching the one managed Pi Hub
requires confirmation, even though Fleet can connect to multiple Hubs. No changes
are made on a declined switch or an invalid catalog. Backup existing files before
writing. Pi setup failure is reported separately and does not undo enrollment.

## Installation and uninstallation

The Hub serves `GET /fleet/enroll.sh` for macOS and Linux. It installs Gateway and
its configuration, credentials, logs and process state under `~/.hub-fleet-gateway`.
The Gateway itself is a single Go program and needs no Node.js runtime.
Pi and Pi extensions are installed outside the Gateway directory and remain
Node applications: the
interactive installer checks or installs Node.js using system package tools
solely because Pi requires it,
installs missing Pi globally through npm and missing Pi packages through Pi.
The Gateway runs the unchanged Node Pi worker sidecar through the user's Pi
installation (61 delivery contract; the sidecar files ship inside the
Gateway's published layout, so they do not depend on npm).
If the npm global bin or package directory is not writable by the current
user, install missing Pi with a per-command npm prefix of `~/.local`, without
sudo or changes to npm configuration. Use `~/.local/bin` on the installer and
service PATH without overriding an existing Pi on PATH. Register the
`hub-fleet-gateway` launcher in `~/.local/bin` without elevation; the Gateway
binary itself never depends on the npm layout. Report any launcher PATH addition needed in a new shell.
After successful Linux enrollment, reload the systemd user units, enable the
Gateway and explicitly restart it. This starts a new installation and ensures
an already running Gateway reads the new executable and all saved pairings.
A rejected enrollment must not restart the service.

When replacing a macOS LaunchAgent, wait for the previous label to disappear
before bootstrapping. Retry transient launchctl error 5 only within a bounded
window and report persistent failures without requesting another enrollment.

If an enrollment POST fails at the transport layer, report the stage, endpoint,
elapsed time and sanitized network cause on stderr and append a UTC timestamped
entry to `enrollment.log` in the Gateway home (private to the user). Never log
credentials, request bodies or headers. Log failures must not hide the network
error. Do not automatically replay the enrollment POST.

The installer configures the working directory,
displays the originating Hub URL before requesting its enrollment token,
enrolls that Hub without retaining the token in Gateway storage, registers and starts its user service, confirms its connection, and reports incomplete steps. Re-running preserves
existing Hub connections and configuration. Already installed Node.js, Pi,
Pi packages, and Gateway are retained. Compare installed Pi and Pi package
versions with the npm registry: report OK when current, show upgrade commands
only when a newer version is confirmed, and report unavailable version checks
without claiming an upgrade is needed. Never upgrade installed components
automatically. The default community packages are `pi-goal-x`, `pi-subagents`,
`pi-web-access`, `pi-presence`, and `@davidroman/pi-loop` for scheduled
prompts and reminders. Enrollment does not create any loops.
MCP uses Pi's built-in extension; the
installer does not install or update a third-party MCP package. Existing
packages are preserved, so users migrating to built-in MCP must explicitly
remove a previously installed MCP package to avoid a duplicate `/mcp` command.
During interactive first-time enrollment, offer to configure `pi-web-access` to
use Exa as its default and only search provider. The prompt defaults to Yes
when the user presses Enter. A No response leaves the Pi web-search config
unchanged. On Yes, merge `searchProvider: "exa"` and
`webSearch.allowedProviders: ["exa"]` into the user's
`~/.pi/agent/web-search.json`, preserving unrelated settings and writing the
file with user-only permissions. Do not prompt during Gateway-only upgrades.
`hub-fleet-gateway upgrade [--origin URL]` fetches the published Gateway download set
from the explicitly specified Hub, or tries configured Hubs in configuration
order until one serves it. If no Hub is available, report failure without
changing the installation. Upgrade only updates Gateway files and its
service, retains existing configuration and credentials, and does not enroll
the installer's source Hub. The service is restarted and its running state is
confirmed; if no configured Hub is connected, report that it will retry. The
downloaded installer also accepts `--upgrade-gateway` for bootstrapping older
installations that do not yet support the command.

### One published layout

The Hub does not ship Gateway program files one download per file. It publishes
one manifest (`GET /downloads/fleet-gateway/manifest.json?platform=<goos>-<goarch>`)
and one gzip tar archive (`GET /downloads/fleet-gateway/hub-fleet-gateway.tar.gz?platform=<goos>-<goarch>`) carrying shared assets and only the requesting platform's Gateway binary. The manifest still lists every supported member and its digest, so a device can verify the global layout revision without downloading unrelated platform binaries. Unqualified legacy requests retain the whole-layout archive. There are no standalone update-tool downloads: the Go
`hub-fleet-gateway` binary carries the updater, so an installer needs nothing but
the manifest and the archive. `internal/fleetgateway/release.go` is the single
authoritative inventory — the cross-compiled `hub-fleet-gateway` program per
supported platform (`bin/hub-fleet-gateway-<goos>-<goarch>[.exe]`), the unchanged
Node Pi worker sidecar files (`app/`), and the installer/launcher scripts
(`connect.sh`, `connect.ps1`) — and `server/src/fleetGatewayDownload.ts` mirrors
those lists. The Hub serves the sources `hub-fleet-gateway/enroll.sh` and
`hub-fleet-gateway/enroll.ps1` and maps them to the existing `connect.*` names
only in the installed layout so older updaters can still verify the archive.
The Hub builds the archive and the gateway revision digest from that
inventory, and the Gateway installs, digests and rolls back the same layout, so a
source file that is not in the inventory neither downloads nor digests and nothing
outside it is reachable as a download. Both Hub container targets build and
ship the five platform binaries outside the mounted data directory. An operator
or development fixture can supply a complete replacement set under
`<dataDir>/hub-fleet-gateway/`; if that directory exists, it must contain all
members. The Hub never mixes bundled and overridden binaries. A Hub missing
any member publishes nothing rather than half a layout. Installers never carry
a second file list; they select this
platform's member from the manifest, and `hub-fleet-gateway upgrade` re-reads the
manifest at runtime for every later update.

All platforms use the installed Go CLI for upgrades (on Windows, the Fleet
command invokes the executable in `bin/`). The CLI verifies and stages the
release, retains the previous sidecar and programs, and restores them on a
swap or installed-revision failure. For a managed install it also restarts the
service, checks that it stays running, and waits for its device connection to the
Hub that supplied the release before removing the previous tree. If activation
fails it restores and restarts the previous release. A manually
managed install retains the previous tree and prints the restart instruction.
The gateway revision covers every published file.

`curl -fsSL '<hub>/fleet/enroll.sh' | bash -s -- --uninstall` stops the Gateway,
attempts to unregister its device from every Hub in the credentials file, and
then deletes `~/.hub-fleet-gateway`. The installed copy can also run `--uninstall`
when a Hub cannot serve the script. Unreachable or failed Hubs are reported but do
not prevent other attempts or local deletion. Uninstallation preserves Pi,
Pi extensions and sessions. Device authentication identifies the exact record;
Hub unregister deletes that device and closes its connection. Deletion is
reported as unsuccessful if its device token is no longer valid.

### Native Windows installer

Run `irm '<hub>/fleet/enroll.ps1' | iex` in an interactive Windows PowerShell
terminal with Node.js 22+ and npm available — prerequisites for Pi, which the
installer installs like the Unix installer does; the Gateway binary itself
needs no runtime. It uses the originating Hub and
current Windows user without elevation. It uses an existing npm-installed Pi
or installs it in the user's npm prefix, with the same default Pi packages.
The Windows installer does not alter Pi's existing web-search settings. If
multiple Node or npm applications are discoverable, each probe and invocation
uses the first application in PowerShell's lookup order, not a combined path.
The one-time enrollment token travels on stdin, never as a native process
argument. The Gateway ignores a leading UTF-8 BOM emitted by Windows
PowerShell, then applies the usual token format checks.

Gateway state lives in `%USERPROFILE%\.hub-fleet-gateway`. Before installing or
enrollment, check that the state directory belongs to the current user, is not a
reparse point, and grants access only to the current user, SYSTEM and local
Administrators. Apply the same checks to an existing credentials file before
reading it. Credentials are created inside that directory and inherit its ACL.
Run the Gateway as an interactive-user scheduled task at logon, and start and
verify the originating Hub connection during installation. The task stores
no login password. Scope both trigger and limited interactive principal to the
current user. Start the native GUI-subsystem tray directly without a console,
script host, elevation or Windows Service. The signed-in user can view each
Hub's connection, reconnect or exit successfully until next logon. Restart on
failure up to three times at one-minute intervals. The verified console CLI
contains the tray image; replace and roll back both together on upgrades.
During migration stop orphaned legacy `run` children before replacing files
and remove the obsolete launcher after task registration. Re-running Connect preserves the installation and other
Hub connections. The downloaded Windows installer is kept with the installation;
its local `--uninstall` stops and removes the task, attempts to unregister
and removes Gateway state without removing Pi. Gateway-only upgrades on Windows
re-run the Hub's `/fleet/enroll.ps1`, which drives the same packaged updater and the
same published layout as every other platform; the Unix CLI commands do not
apply to Windows.

## Pending design

Gateway and Pi interfaces, configuration schema and synchronization details,
command arguments and interactions, platform-specific service registration and
privileges, authentication
details, installer command syntax, and diagnostic details are not specified yet.

### Initial Gateway connection slice

The standalone Gateway supports WebSocket only; entries pinning a retired
transport report unsupported without falling back. `hub-fleet-gateway enroll <url>` reads an
optional enrollment token from standard input, exchanges it for a device token,
and stores only the token (an auth-off Hub accepts a blank token). Configure
`hubs` separately; `hub-fleet-gateway run` connects
configured entries concurrently. SIGHUP reloads valid configuration while
leaving unchanged connections intact. This slice does not implement hub removal,
Pi operations, or the HTTP/3 client. HTTP redirects are rejected for requests
containing credentials. The installer protects the credential directory and file on each supported platform.
