# Managed Engine-Device Tailnet (Headscale)

The Hub can issue a single-use Tailnet join key as part of [engine-device enrollment](../../docs/spec/61-device-compat.md#enrollment-lifecycle) and [fleet enrollment](../../docs/spec/63-unified-device-enrollment.md). This does not enable Trusted LAN, replace Admin authentication, or cross device kinds: an enrolled engine device never becomes a Fleet device, and per-key Fleet devices are isolated from engine devices and from each other's keys by tag (spec 63).

## Preview topology

- Run a dedicated Headscale instance with persistent private data and separate policy for Preview. Keep its management HTTP API inside the private host/container network. The logical Headscale instance must not be shared with production.
- Run that instance inside the SAME Compose project as its Hub: the root `docker-compose.yml` ships a profile-gated `headscale` service that only appears when the instance `.env` sets `COMPOSE_PROFILES=headscale`. One instance's `up`/`stop`/`down` then covers Hub, Pi sidecar, and Headscale together — a stopped Hub never leaves an orphaned control plane behind (and vice versa). Its persistent state lives in `headscale/{config,data,run}` beside the checkout; `headscale/config/config.yaml` must set `policy.mode: database` and the public `server_url`.
- Give Tailscale clients an HTTPS control origin reachable before they join. On Sailor the Preview pilot uses `https://direct.sailor.example.invalid` on the existing Caddy TLS listener. Caddy dispatches `/key`, `/ts2021`, and `/machine/ping-response` to Headscale bound on host loopback; the website's other paths are unchanged. Do not proxy `/api/v1/*`, gRPC, metrics, or the Unix socket. Use the direct origin rather than the Cloudflare-proxied Admin origin for Tailscale control traffic.
- Admit the Hub and device nodes with distinct tags: `tag:engine` for engine devices and one Hub-generated `tag:fleet-<hash>` per owner key. Allow the Hub tag to reach device tags (engine only on TCP 8192); devices reach the Hub and their own tag only; route/exit-node auto-approval stays off. Default deny everything else. The pilot may use public DERP relays as encrypted transport fallback; control and credentials remain self-hosted.
- The Hub renders and uploads this policy from its enrollment/device tables on every enroll and unenroll; edit it in the Hub, not in the Headscale console. Run Headscale with `policy.mode: database` (0.29's literal for the DB-backed policy the `PUT /api/v1/policy` SetPolicy API requires; the config key is top-level `policy`, not `acl`). The rendered document is Tailscale-compatible ACL JSON: `tagOwners` registers every tag with self-ownership (claiming a tag requires holding it, so no interactive user can self-assert a device tag), rule `dst` strings are `<tag>:<ports>` with the protocol in the rule's `proto` field, and `autoApprovers` stays empty (`routes: {}`, `exitNode: []`).
- The Hub's `depends_on` on the profiled `headscale` service is `required: false`, so instances without the profile stay valid. Only the operator-chosen loopback port (`HEADSCALE_HOST_BIND:HEADSCALE_HOST_PORT`, default `127.0.0.1:18080`) is published for the Caddy-fronted Tailscale control origin.

## Hub settings

Set all five `HUB_HEADSCALE_*` settings in `.env` together (renamed from `DEVICE_COMPAT_HEADSCALE_*` with the enrollment rework, spec 63). With all unset, enrollment skips tailnet admission and devices must already be on a Tailnet.

| Setting | Meaning |
| --- | --- |
| `HUB_HEADSCALE_LOGIN_URL` | The public HTTPS client control origin, not the Admin/Preview website. |
| `HUB_HEADSCALE_API_URL` | Private Headscale REST origin. With the co-located profile this is service DNS, `http://headscale:8080`; a separately hosted instance needs whatever private origin reaches it, e.g. `http://headscale-preview-management:8080`. |
| `HUB_HEADSCALE_TOKEN_FILE` | A file inside the Hub container containing the dedicated management API key. Use `/run/hub-headscale/management.token` with the Compose mount. |
| `HUB_HEADSCALE_USER_ID` | Headscale's numeric local user ID for device admission, not a Hub or Fleet key. |
| `HUB_HEADSCALE_TAG` | ACL tag for engine-device nodes, e.g. `tag:engine`; fleet tags are derived from key ids and are not configured here. |

Place the key at `.runtime/hub-headscale/management.token`, readable by the container user (`0600`, normally UID 1000). Keep it out of Git, logs, `.env`, and the public install command; rotate it before expiry. Only the Hub uses this key to issue a short-lived pre-auth key, verify the IP belongs to that key's node, and revoke that node. The private API's version and response contract should be checked against the deployed Headscale image; the above pilot uses v0.29.7.

Install the `linux-amd64` and `linux-arm64` `hub-engine-daemon` binaries built from the exact candidate in the instance data directory at `hub-engine-daemon/hub-engine-daemon-linux-<arch>`. The [single-Hub installer](../../docs/spec/61-device-compat.md#single-hub-implementation) can install the system Tailscale client on supported apt-based systems and start its daemon. It still requires a logged-out client and sudo authorization to join. It never logs out an unrelated live Tailscale installation.

## Userspace pairings and Hub link

For the independent userspace path, run one `hub-engine-daemon hub-link` beside
its Hub in a **shared, instance-specific network namespace**. The link
listens only on loopback (default `127.0.0.1:9193`); do not expose it through
public Caddy. Set `HUB_ENGINE_LINK_PORT=9193` in the Hub and mount the
same private Hub instance ID file into both processes (`HUB_ENGINE_INSTANCE_ID_FILE`
in the Hub, `HUB_LINK_INSTANCE_ID_FILE` in the link). The Hub generates its ID
when it first uses the link configuration; preserve it on restarts and never
copy it to a different Hub. The link also takes `HUB_LINK_STATE_DIR`
(private, persisted), `HUB_LINK_BOOTSTRAP_ORIGIN` (the Hub's HTTPS origin),
`HUB_LINK_HEADSCALE_ORIGIN`, and a private `HUB_LINK_JOIN_KEY_FILE` for
first admission. Provision the link as a Hub-tagged node on this Headscale.
With a link configured, the Admin installer uses a shared device service
that adds userspace pairings without changing the system Tailnet login.

## Engine-device tailnet suite

Run `bash e2e/devices/engine-daemon-tailnet.test.sh` (part of
`pnpm run test:e2e:devices:engine`) with Docker available and
`headscale/headscale:0.29.7` and `node:22-bookworm` locally available. It creates
an internal Docker network with two real Headscale instances, a disposable
CA, and four userspace nodes. The two device nodes must receive the same
IPv4; the test checks crossed device tokens, fail-closed dialing after one
node stops, and reconnecting with persistent node state. Its second half sets
side a to the Hub-rendered policy document and asserts the exact reachability
matrix that document promises — engine↔engine on TCP 8192, Hub→engine, and
cross-tag engine↔fleet denial — over both the CGNAT and ULA families. It does
not deploy a Hub or substitute for the complete enrollment acceptance in
spec 61. The suite carries the same five-minute wall-clock budget as the mode
matrix suites; `LAB_KEEP=1` leaves its containers up for a post-mortem.

## Engine auth-on mode-matrix suite

```sh
pnpm build
docker build --target runtime -t compat-lab-hub:runtime .
docker build -f deploy/tests/fixtures/compat-lab/Dockerfile.device \
  -t compat-lab-device:ubuntu24 deploy/tests/fixtures/compat-lab
bash e2e/devices/engine-auth-on.test.sh fresh
bash e2e/devices/engine-auth-on.test.sh resume
```

## Fleet-device mode-matrix suites

`fleet-device-auth-on.test.sh` and `fleet-device-auth-off.test.sh` reuse the
Hub image above and add the fleet fixture — a Node + Pi runtime whose gateway
embeds its own tailnet node (no system Tailscale client):

```sh
docker build -f deploy/tests/fixtures/compat-lab/Dockerfile.fleet-device \
  -t compat-lab-fleet-device:ubuntu24 deploy/tests/fixtures/compat-lab
bash e2e/devices/fleet-device-auth-on.test.sh
bash e2e/devices/fleet-device-auth-off.test.sh
```

Use a disposable Linux Docker VM with private cgroup namespaces: the Ubuntu
fixture needs `--privileged --cgroupns=private` to run real systemd and reboot.
No ports are published and the lab never joins a host Tailnet. The script runs
one real Hub (with its tailnet ingress node splicing plain-HTTP device traffic over loopback) and
one real Headscale instance on an internal network, tagged `tag:hub` and
`tag:engine` as above. The device starts with a loopback TensorFold **wire
fixture**, not GPU inference. It obtains real Admin-issued commands, gets a
real installer kill at two boundaries and asserts each one left no engine node
behind, lets the retry finish the enrollment, reboots the device and checks
that the same pairing and node survive, proves plane independence by blinding
the data-plane bridge, switches device modes over the dialed control plane,
and confirms that unenroll retires the node and the device token together. It
also asserts the mode boundaries themselves: an authenticated Hub with an
incomplete `HUB_HEADSCALE_*` set, and `TRUSTED_LAN_MODE=1` with leftover
Headscale settings, must both refuse to boot. The suite removes its
containers, network and local secrets on exit; set `COMPAT_LAB_HUB_IMAGE` /
`COMPAT_LAB_DEVICE_IMAGE` to use other compatible images. It is one cell of
the spec 63 mode matrix (see
[63-unified-device-enrollment.md](../../docs/spec/63-unified-device-enrollment.md));
its trusted-LAN sibling is `engine-auth-off.test.sh`, and the fleet surface is
covered by `fleet-device-auth-{on,off}.test.sh`. This is not a physical GPU
test or the full repository regression suite.

## Acceptance

1. Verify the public control origin serves the Tailscale discovery and handshake and that the management API is not public. Check that the old HTTPS website and its authentication still work.
2. Enroll a fresh supported Linux device from the real Admin dialog with no preconfigured hardware target. Verify Tailnet membership with `tag:engine`, the paired inference endpoint, fresh hardware/inference telemetry on the device card, and mode status where supported. The device token authenticates only monitor/control on that Hub; inference auth uses the separate provider API key; enrolling one device grants it no reach to other tenants' nodes (cross-tag v4/v6 unreachable).
3. Revoke only the test enrollment and check that its key, node, endpoint, and live connection stop working; the Hub and unrelated devices must remain connected. Retain rollback copies of the original device installation and runtime configuration before replacing either.
