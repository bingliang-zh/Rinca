// Enrollment ceremony tests (spec 63): the one-time code rides stdin, the Hub
// redeems it into a 43-character base64url device token, and the pairing is
// persisted only after the device-surface protocol handshake agrees. Every
// case runs against an in-process Hub; nothing here touches the network.

package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/fleetgateway"
)

// enrollToken is a Hub-minted one-time enrollment code: the same 43-character
// base64url shape as a device token.
const enrollToken = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

// hubCall is one request the gateway made during enrollment.
type hubCall struct {
	method string
	path   string
	auth   string
	body   string
}

// hubRecorder is the Hub every enroll test talks to. Handlers answer the
// device-transport discovery that closes the ceremony unless the test overrides
// the outcome, so a test that reaches persistence proves the handshake too.
type hubRecorder struct {
	t      *testing.T
	server *httptest.Server

	mu      sync.Mutex
	calls   []hubCall
	answers map[string]func(http.ResponseWriter, *http.Request)
}

func newHubRecorder(t *testing.T) *hubRecorder {
	t.Helper()
	hub := &hubRecorder{t: t, answers: map[string]func(http.ResponseWriter, *http.Request){}}
	hub.server = httptest.NewServer(http.HandlerFunc(hub.serve))
	t.Cleanup(hub.server.Close)
	return hub
}

// on installs the reply for one request path, e.g. "POST /api/fleet/enroll".
func (h *hubRecorder) on(pattern string, answer func(http.ResponseWriter, *http.Request)) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.answers[pattern] = answer
}

func (h *hubRecorder) serve(w http.ResponseWriter, r *http.Request) {
	recorder := "POST /api/fleet/enroll/tailnet-key"
	if r.URL.Path != "/api/fleet/enroll/tailnet-key" {
		recorder = r.Method + " " + r.URL.Path
	}
	raw := ""
	if r.Body != nil {
		contents, _ := io.ReadAll(io.LimitReader(r.Body, 16*1024))
		raw = string(contents)
	}
	h.mu.Lock()
	h.calls = append(h.calls, hubCall{
		method: r.Method, path: r.URL.Path,
		auth: r.Header.Get("Authorization"), body: raw,
	})
	answer, ok := h.answers[recorder]
	h.mu.Unlock()
	if !ok {
		switch r.URL.Path {
		case "/api/fleet/enroll":
			writeJSON(w, http.StatusOK, map[string]any{"device_token": deviceTokenA})
		case "/api/fleet/device/confirm-enrollment":
			w.WriteHeader(http.StatusNoContent)
		case "/api/fleet/device/transports":
			writeJSON(w, http.StatusOK, map[string]any{
				"protocol_version": fleetgateway.ProtocolVersion,
				"transports":       []string{"websocket"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
		return
	}
	answer(w, r)
}

// requests lists the recorded requests in arrival order.
func (h *hubRecorder) requests() []hubCall {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]hubCall(nil), h.calls...)
}

const (
	deviceTokenA = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG"
	deviceTokenB = "ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ"
)

// fakeNode is the pairing's embedded tailnet node seam: it records the
// admission key it was asked to join with and reports a tailnet address.
type fakeNode struct {
	addr      netip.Addr
	err       error
	routeErr  error
	dial      fleetgateway.TailnetDial
	transport http.RoundTripper
	dialed    []string
	mu        sync.Mutex
	joinCalls int
	sawKey    string
}

func (f *fakeNode) Join(_ context.Context, pairing *Pairing, key string) (netip.Addr, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.joinCalls++
	f.sawKey = key
	if f.err != nil {
		return netip.Addr{}, f.err
	}
	stampIdentity(pairing)
	return f.addr, nil
}

func (f *fakeNode) calls() (int, string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.joinCalls, f.sawKey
}

func (f *fakeNode) Route(context.Context, *Pairing) (fleetgateway.TailnetDial, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.routeErr != nil {
		return nil, f.routeErr
	}
	if f.dial == nil {
		return nil, nil
	}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		f.mu.Lock()
		f.dialed = append(f.dialed, address)
		dialer := f.dial
		f.mu.Unlock()
		return dialer(ctx, network, address)
	}, nil
}

func (f *fakeNode) DeviceTransport(context.Context, *Pairing) (http.RoundTripper, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.routeErr != nil {
		return nil, f.routeErr
	}
	if f.transport == nil {
		return nil, nil
	}
	return roundTripperFunc(func(request *http.Request) (*http.Response, error) {
		f.mu.Lock()
		f.dialed = append(f.dialed, request.URL.Host)
		f.mu.Unlock()
		return f.transport.RoundTrip(request)
	}), nil
}

type roundTripperFunc func(*http.Request) (*http.Response, error)

func (f roundTripperFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func (f *fakeNode) dialAddresses() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.dialed...)
}

// tailnetRoute is the request-layer stand-in for the pairing's embedded node: a
// managed pairing reaches its Hub dial address only through that node, so this
// carries a tailnet-addressed request to the in-process Hub and records the
// address the Gateway addressed it to.
type tailnetRoute struct {
	server *httptest.Server

	mu    sync.Mutex
	hosts []string
}

func (r *tailnetRoute) RoundTrip(request *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.hosts = append(r.hosts, request.URL.Host)
	r.mu.Unlock()
	forwarded := request.Clone(request.Context())
	forwarded.URL.Scheme = "http"
	forwarded.URL.Host = r.server.Listener.Addr().String()
	return r.server.Client().Transport.RoundTrip(forwarded)
}

func (r *tailnetRoute) dialed() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.hosts...)
}

func gatewayState(t *testing.T) *State {
	t.Helper()
	state, err := NewState(filepath.Join(t.TempDir(), "gateway-home"))
	if err != nil {
		t.Fatalf("NewState: %v", err)
	}
	return state
}

func enrollHub(t *testing.T, state *State, hubURL string, node TailnetJoiner) (*Pairing, error) {
	t.Helper()
	return Enroll(EnrollTarget{
		HubURL:          hubURL,
		EnrollmentToken: enrollToken,
		State:           state,
		Node:            node,
	})
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

// TestEnrollRedeemsAndPersists covers the auth-off (trusted-LAN) ceremony: the
// Hub manages no tailnet admission (404), the redeem carries hostname and
// platform plus the one-time code, and the pairing lands in the state dir.
func TestEnrollRedeemsAndPersists(t *testing.T) {
	hub := newHubRecorder(t)
	state := gatewayState(t)

	pairing, err := enrollHub(t, state, hub.server.URL, nil)
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if pairing.DeviceToken != deviceTokenA {
		t.Fatalf("pairing token = %q", pairing.DeviceToken)
	}

	var redeem, discovery *hubCall
	for _, call := range hub.requests() {
		switch call.path {
		case "/api/fleet/enroll/tailnet-key":
			// A plain Hub manages no tailnet admission, and the one-time code
			// rides this request too.
			if call.auth != "Bearer "+enrollToken {
				t.Errorf("admission request auth = %q", call.auth)
			}
		case "/api/fleet/enroll":
			redeem = &call
		case "/api/fleet/device/confirm-enrollment":
			discovery = &call
		}
	}
	if redeem == nil {
		t.Fatal("the gateway never posted the enrollment token to the Hub")
	}
	if redeem.method != http.MethodPost || redeem.auth != "Bearer "+enrollToken {
		t.Errorf("redeem request: %s auth=%q", redeem.method, redeem.auth)
	}
	var sent map[string]any
	if json.Unmarshal([]byte(redeem.body), &sent) != nil {
		t.Fatalf("redeem body is not JSON: %q", redeem.body)
	}
	platform, _ := devicePlatform(runtime.GOOS)
	if sent["platform"] != platform {
		t.Errorf("redeem platform = %v, want %s", sent["platform"], platform)
	}
	if host, _ := sent["hostname"].(string); host == "" || strings.Contains(host, ".") {
		t.Errorf("redeem hostname = %v, want the short hostname", sent["hostname"])
	}
	if _, ok := sent["tailnetAddress"]; ok {
		t.Error("an auth-off enrollment must not send a tailnet address")
	}
	if discovery == nil || discovery.auth != "Bearer "+deviceTokenA {
		t.Fatalf("the protocol handshake must ride the new device token: %+v", discovery)
	}

	pairings, err := state.LoadPairings()
	if err != nil {
		t.Fatalf("LoadPairings: %v", err)
	}
	stored := pairings[strings.TrimRight(hub.server.URL, "/")]
	if stored == nil || stored.DeviceToken != deviceTokenA {
		t.Fatalf("persisted pairings = %+v", pairings)
	}
	credential, err := os.ReadFile(state.CredentialsPath())
	if err != nil {
		t.Fatalf("credentials file: %v", err)
	}
	if strings.Contains(string(credential), enrollToken) {
		t.Error("the one-time enrollment token must never be retained (spec 63)")
	}
	if !strings.Contains(string(credential), deviceTokenA) {
		t.Error("the Hub-issued device token was not persisted")
	}
	for path, want := range map[string]os.FileMode{
		state.CredentialsPath(): 0o600,
	} {
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", path, err)
		}
		if info.Mode().Perm() != want {
			t.Errorf("%s mode = %04o, want %04o", filepath.Base(path), info.Mode().Perm(), want)
		}
	}
	// The enroll CLI also records the Hub in config.json (rememberHub).
	if err := rememberHub(state, hub.server.URL); err != nil {
		t.Fatalf("rememberHub: %v", err)
	}
	configInfo, err := os.Stat(state.ConfigPath())
	if err != nil {
		t.Fatalf("config file: %v", err)
	}
	if configInfo.Mode().Perm() != 0o600 {
		t.Errorf("config.json mode = %04o, want private 0600", configInfo.Mode().Perm())
	}
	config, err := state.LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if len(config.Hubs) != 1 || config.Hubs[0].URL != strings.TrimRight(hub.server.URL, "/") {
		t.Fatalf("configured hubs = %+v", config.Hubs)
	}
}

// TestEnrollManagedHubJoinsTailnet covers the auth-on half of spec 63: the
// pairing joins with its own embedded node, redeems with that tailnet address,
// and persists the dial address the Hub publishes for every later request.
func TestEnrollManagedHubJoinsTailnet(t *testing.T) {
	hub := newHubRecorder(t)
	hub.on("POST /api/fleet/enroll/tailnet-key", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"login_url": "https://headscale.example",
			"key":       "admissionKEY0123456789abcdef",
		})
	})
	hub.on("POST /api/fleet/enroll", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"device_token": deviceTokenA,
			"dial_url":     "https://100.100.100.7",
		})
	})
	state := gatewayState(t)
	node := &fakeNode{addr: netip.MustParseAddr("100.64.5.6"), transport: &tailnetRoute{server: hub.server}}

	// No Transport injected: this exercises the production branch where the
	// post-redeem device request routes through the joiner's node route.
	target := EnrollTarget{
		HubURL: hub.server.URL, EnrollmentToken: enrollToken,
		State: state, Node: node,
	}
	if _, err := Enroll(target); err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	// Every device-surface request after redeem rides the dial address through
	// the pairing's node, never the public bootstrap URL (spec 63 mode binding).
	routed := node.dialAddresses()
	if len(routed) != 1 || !strings.HasPrefix(routed[0], "100.100.100.7") {
		t.Errorf("the device surface was never reached through the pairing node: %v", routed)
	}
	joins, key := node.calls()
	if joins != 1 || key != "admissionKEY0123456789abcdef" {
		t.Fatalf("embedded node join calls = %d key = %q", joins, key)
	}
	for _, call := range hub.requests() {
		if call.path != "/api/fleet/enroll" {
			continue
		}
		var sent map[string]any
		if json.Unmarshal([]byte(call.body), &sent) != nil {
			t.Fatalf("redeem body: %q", call.body)
		}
		if sent["tailnetAddress"] != "100.64.5.6" {
			t.Errorf("redeem tailnetAddress = %v", sent["tailnetAddress"])
		}
	}

	pairings, err := state.LoadPairings()
	if err != nil {
		t.Fatalf("LoadPairings: %v", err)
	}
	stored := pairings[strings.TrimRight(hub.server.URL, "/")]
	if stored == nil {
		t.Fatal("the managed pairing was not persisted")
	}
	if stored.DialURL != "https://100.100.100.7" || stored.HeadscaleURL != "https://headscale.example" {
		t.Errorf("persisted pairing = %+v", stored)
	}
	// The embedded-node identity pins the bootstrap origin from the first
	// moment: run() re-validates Identity against the persisted pairing, and a
	// pairing enrolled without its bootstrap URL can never reopen its node.
	if stored.BootstrapURL != strings.TrimRight(hub.server.URL, "/") {
		t.Errorf("persisted bootstrapUrl = %q, want the enrollment URL", stored.BootstrapURL)
	}
	running := *stored
	running.BootstrapURL = "https://hub.example"
	if _, err := running.tailnetIdentity(); err != nil {
		t.Errorf("the persisted pairing must carry a complete embedded-node identity: %v", err)
	}
	if stored.JoinKey != "admissionKEY0123456789abcdef" {
		t.Error("the spent admission key must stay beside the pairing for an interrupted install")
	}
	if !stored.managed() {
		t.Error("a pairing with a tailnet dial address must route through its node")
	}
	if stored.deviceURL(hub.server.URL) != "https://100.100.100.7" {
		t.Error("device traffic must use the dial address, never the bootstrap URL")
	}
}

// TestEnrollAuthOnHubWithoutNodeRefuses describes the failure before the code
// is consumed: an auth-on Hub needs an embedded node this Gateway does not
// have, and enrollment stops rather than redeeming plain.
func TestEnrollAuthOnHubWithoutNodeRefuses(t *testing.T) {
	hub := newHubRecorder(t)
	hub.on("POST /api/fleet/enroll/tailnet-key", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"login_url": "https://headscale.example",
			"key":       "admissionKEY0123456789abcdef",
		})
	})
	state := gatewayState(t)

	if _, err := enrollHub(t, state, hub.server.URL, nil); err == nil {
		t.Fatal("an auth-on Hub without an embedded node must refuse enrollment")
	}
	for _, call := range hub.requests() {
		if call.path == "/api/fleet/enroll" {
			t.Fatal("the one-time code must not be redeemed when the tailnet join cannot run")
		}
	}
	if _, err := os.Stat(state.CredentialsPath()); err == nil {
		t.Error("a refused enrollment must persist no credentials")
	}
}

// TestEnrollRejectsMalformedDeviceToken pins the credential shape: a Hub that
// answers with a wrong-charset or wrong-length token is a broken or hostile
// Hub, and nothing is persisted.
func TestEnrollRejectsMalformedDeviceToken(t *testing.T) {
	for name, token := range map[string]string{
		"too short":   "abcdef",
		"44 chars":    deviceTokenA + "A",
		"bad charset": strings.Repeat("a", 42) + "+",
		"padded":      strings.Repeat("a", 42) + "=",
		"empty":       "",
		"absent":      "",
	} {
		t.Run(name, func(t *testing.T) {
			hub := newHubRecorder(t)
			hub.on("POST /api/fleet/enroll", func(w http.ResponseWriter, _ *http.Request) {
				if name == "absent" {
					writeJSON(w, http.StatusOK, map[string]any{"dial_url": "https://100.100.100.7"})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"device_token": token})
			})
			state := gatewayState(t)
			_, err := enrollHub(t, state, hub.server.URL, nil)
			if err == nil {
				t.Fatalf("a %s device token must be rejected", name)
			}
			if !strings.Contains(err.Error(), "enrollment") {
				t.Errorf("a malformed device token must report a clear enrollment error, got %q", err)
			}
			if _, err := os.Stat(state.CredentialsPath()); !os.IsNotExist(err) {
				t.Errorf("a rejected device token persisted credentials (%v)", err)
			}
			for _, call := range hub.requests() {
				if strings.HasPrefix(call.path, "/api/fleet/device/") {
					t.Error("a malformed token must never reach the device surface")
				}
			}
		})
	}
}

// TestEnrollProtocolMismatch: the handshake rides the device surface right
// after redeem, and a version the Gateway cannot speak is the Hub's
// "upgrade the agent and re-enroll" signal — no credential is kept.
func TestEnrollProtocolMismatch(t *testing.T) {
	hub := newHubRecorder(t)
	hub.on("POST /api/fleet/device/confirm-enrollment", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusConflict, map[string]any{"error": "protocol_version_mismatch"})
	})
	state := gatewayState(t)

	_, err := enrollHub(t, state, hub.server.URL, nil)
	if err == nil {
		t.Fatal("a protocol version this Gateway does not speak must fail enrollment")
	}
	message := err.Error()
	for _, want := range []string{"upgrade", "re-enroll"} {
		if !strings.Contains(strings.ToLower(message), want) {
			t.Errorf("protocol mismatch error %q does not mention %q", message, want)
		}
	}
	if _, statErr := os.Stat(state.CredentialsPath()); !os.IsNotExist(statErr) {
		t.Errorf("a protocol-mismatched pairing must persist no credentials (%v)", statErr)
	}
}

func TestEnrollmentRetriesConfirmationWithoutRebootstrapping(t *testing.T) {
	hub := newHubRecorder(t)
	state := gatewayState(t)
	hub.on("POST /api/fleet/device/confirm-enrollment", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	if _, err := enrollHub(t, state, hub.server.URL, nil); err == nil {
		t.Fatal("expected confirmation failure")
	}
	if _, err := os.Stat(state.CredentialsPath()); !os.IsNotExist(err) {
		t.Fatalf("staged pairing replaced active credentials: %v", err)
	}
	hub.on("POST /api/fleet/device/confirm-enrollment", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	if _, err := enrollHub(t, state, hub.server.URL, nil); err != nil {
		t.Fatalf("retry: %v", err)
	}
	var bootstraps, confirmations int
	for _, call := range hub.requests() {
		switch call.path {
		case "/api/fleet/enroll":
			bootstraps++
		case "/api/fleet/device/confirm-enrollment":
			confirmations++
			if call.auth != "Bearer "+deviceTokenA {
				t.Fatal("retry did not reuse the staged device credential")
			}
		}
	}
	if bootstraps != 1 || confirmations != 2 {
		t.Fatalf("got %d bootstrap calls and %d confirmations", bootstraps, confirmations)
	}
}

// TestEnrollUnauthorizedIsReportedAsABadCode: 401 means the code was already
// used, revoked or expired — the operator needs a fresh one, not a retry.
func TestEnrollUnauthorizedIsReportedAsABadCode(t *testing.T) {
	hub := newHubRecorder(t)
	hub.on("POST /api/fleet/enroll", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	state := gatewayState(t)

	_, err := enrollHub(t, state, hub.server.URL, nil)
	if err == nil {
		t.Fatal("a 401 redeem must fail enrollment")
	}
	if !strings.Contains(err.Error(), "enrollment token") || !strings.Contains(err.Error(), "new one") {
		t.Errorf("401 must be reported as an invalid or used enrollment code, got %q", err)
	}
	if _, statErr := os.Stat(state.CredentialsPath()); !os.IsNotExist(statErr) {
		t.Errorf("a 401 must persist no credentials (%v)", statErr)
	}
}

// TestEnrollValidatesInputs proves the ceremony refuses bad shapes locally: a
// malformed Hub URL, a malformed enrollment code, and an unwritable state dir
// are each reported without a single request reaching the Hub.
func TestEnrollValidatesInputs(t *testing.T) {
	hub := newHubRecorder(t)
	state := gatewayState(t)
	for name, target := range map[string]EnrollTarget{
		"invalid Hub URL": {
			HubURL: "not a url", EnrollmentToken: enrollToken, State: state,
		},
		"malformed enrollment code": {
			HubURL: hub.server.URL, EnrollmentToken: "short", State: state,
		},
		"unwritable state dir": {
			HubURL: hub.server.URL, EnrollmentToken: enrollToken,
			State: &State{Home: filepath.Join(state.Home, "blocked", "home")},
		},
	} {
		target.Node = nil
		if _, err := Enroll(target); err == nil {
			t.Errorf("%s must be rejected before the one-time code is consumed", name)
		}
	}
	for _, call := range hub.requests() {
		t.Errorf("input validation must not reach the Hub: %s %s", call.method, call.path)
	}
}
