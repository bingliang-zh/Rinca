// Unenroll subcommand tests (spec 63): local uninstall asks each paired Hub to
// remove this device. A managed (auth-on) pairing must reach the device surface
// through its own tailnet node — never the plain bootstrap URL, which the Hub
// gates with a 403 — while a plain pairing goes direct. The reply decides
// whether the operator is told removal is confirmed, pending, or unconfirmed.

package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/fleetgateway"
)

const unenrollDeviceToken = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"

// unenrollDeviceTransport is an injected device route that also records whether
// unenroll asked for it (a managed pairing must; a plain pairing must not).
type unenrollDeviceTransport struct {
	transport http.RoundTripper
	called    *bool
}

func (u unenrollDeviceTransport) DeviceTransport(context.Context, *Pairing) (http.RoundTripper, error) {
	if u.called != nil {
		*u.called = true
	}
	return u.transport, nil
}

// unenrollNodeRoute is the pairing node's device route: it records the dial
// host the request carried and forwards it to the reachable Hub surface.
type unenrollNodeRoute struct {
	forward *httptest.Server

	mu    sync.Mutex
	hosts []string
}

func (r *unenrollNodeRoute) RoundTrip(request *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.hosts = append(r.hosts, request.URL.Host)
	r.mu.Unlock()
	forwarded := request.Clone(request.Context())
	forwarded.URL.Scheme = "http"
	forwarded.URL.Host = r.forward.Listener.Addr().String()
	return r.forward.Client().Transport.RoundTrip(forwarded)
}

func (r *unenrollNodeRoute) dialed() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.hosts...)
}

// countingSurface is the Hub's unenroll endpoint plus a hit counter, so a test
// can prove the plain bootstrap URL was (or was not) contacted.
func countingSurface(t *testing.T, status int) (*httptest.Server, *int) {
	t.Helper()
	hits := new(int)
	var mu sync.Mutex
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/fleet/device/unenroll" {
			t.Errorf("unexpected unenroll path %q", r.URL.Path)
		}
		mu.Lock()
		*hits++
		mu.Unlock()
		w.WriteHeader(status)
	}))
	t.Cleanup(server.Close)
	return server, hits
}

func TestUnenrollPlainPairingGoesDirectToTheHub(t *testing.T) {
	hub, hits := countingSurface(t, http.StatusNoContent)
	status, err := unenrollPairing(context.Background(), hub.URL, &Pairing{DeviceToken: unenrollDeviceToken},
		unenrollDeviceTransport{})
	if err != nil {
		t.Fatalf("unenrollPairing: %v", err)
	}
	if status != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", status)
	}
	if *hits != 1 {
		t.Fatalf("plain pairing contacted the Hub %d times, want the configured Hub once", *hits)
	}
}

func TestUnenrollManagedPairingRoutesThroughItsNode(t *testing.T) {
	// The dial address is the literal tailnet address the Hub published; the
	// bootstrap URL is a different, plain origin a managed pairing must never
	// send device traffic to. The injected route stands in for the pairing's
	// node: it records the dial host and forwards to the reachable Hub surface.
	plainSurface, plainHits := countingSurface(t, http.StatusForbidden)
	hubSurface, hubHits := countingSurface(t, http.StatusNoContent)
	node := &unenrollNodeRoute{forward: hubSurface}
	var routed bool
	status, err := unenrollPairing(context.Background(), plainSurface.URL,
		&Pairing{DeviceToken: unenrollDeviceToken, DialURL: "https://100.64.9.9"},
		unenrollDeviceTransport{transport: node, called: &routed})
	if err != nil {
		t.Fatalf("unenrollPairing: %v", err)
	}
	if !routed {
		t.Fatal("a managed pairing must reach the device surface through its node")
	}
	if status != http.StatusNoContent {
		t.Fatalf("status = %d, want 204 via the node route", status)
	}
	if dialed := node.dialed(); len(dialed) != 1 || dialed[0] != "100.64.9.9" {
		t.Fatalf("node dialed %v, want the dial address 100.64.9.9", dialed)
	}
	if *hubHits != 1 {
		t.Fatalf("the Hub surface served %d requests via the node, want 1", *hubHits)
	}
	if *plainHits != 0 {
		t.Fatalf("a managed unenroll contacted the plain bootstrap URL %d times", *plainHits)
	}
}

func TestUnenrollManagedPairingWithoutARouteFails(t *testing.T) {
	// No route available (nil transport): the pairing cannot prove removal, so
	// it must fail rather than fall back to the plain URL that answers 403.
	plainSurface, plainHits := countingSurface(t, http.StatusForbidden)
	_, err := unenrollPairing(context.Background(), plainSurface.URL,
		&Pairing{DeviceToken: unenrollDeviceToken, DialURL: "https://100.64.9.9"},
		unenrollDeviceTransport{transport: nil})
	if err == nil {
		t.Fatal("a managed pairing with no node route must fail, not use the plain URL")
	}
	if *plainHits != 0 {
		t.Fatalf("a failed managed unenroll contacted the plain URL %d times", *plainHits)
	}
}

func TestDescribeUnenrollClassification(t *testing.T) {
	probe := func(status int, err error) (string, bool) {
		return describeUnenroll("https://hub.example", status, err)
	}
	for _, proceed := range []struct {
		status int
		err    error
	}{
		{http.StatusNoContent, nil},          // confirmed removal
		{http.StatusServiceUnavailable, nil}, // Hub queued the removal
	} {
		if line, failed := probe(proceed.status, proceed.err); failed || line == "" {
			t.Fatalf("status %d must not block local uninstall: %q, failed=%v", proceed.status, line, failed)
		}
	}
	for _, warn := range []struct {
		status int
		err    error
	}{
		{http.StatusUnauthorized, nil}, // rejected credential is not evidence of removal
		{http.StatusForbidden, nil},    // an unexpected answer
		{0, context.DeadlineExceeded},  // an unreachable Hub
	} {
		if line, failed := probe(warn.status, warn.err); !failed || line == "" {
			t.Fatalf("status %d err %v must warn the operator: %q, failed=%v", warn.status, warn.err, line, failed)
		}
	}
}

func TestUnenrollRequiresHubReceiptForQueuedRemoval(t *testing.T) {
	for _, reply := range []struct {
		body   string
		queued bool
	}{{`{"error":"device_removal_pending"}`, true}, {`<html>proxy unavailable</html>`, false}, {`{"error":"unavailable"}`, false}} {
		hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(reply.body))
		}))
		status, err := unenrollPairing(context.Background(), hub.URL, &Pairing{DeviceToken: unenrollDeviceToken}, nil)
		hub.Close()
		if status != http.StatusServiceUnavailable || (err == nil) != reply.queued {
			t.Fatalf("%s: status=%d err=%v", reply.body, status, err)
		}
	}
}

// TestUnenrollCLIUnregistersEveryPlainPairing drives the whole command path:
// load the state file, contact each Hub, succeed when the device surface
// confirms removal.
func TestUnenrollCLIUnregistersEveryPlainPairing(t *testing.T) {
	if !fleetgateway.ValidDeviceToken(unenrollDeviceToken) {
		t.Fatal("fixture device token is not valid")
	}
	state, err := NewState(filepath.Join(t.TempDir(), "gateway-home"))
	if err != nil {
		t.Fatalf("NewState: %v", err)
	}
	hub, hits := countingSurface(t, http.StatusNoContent)
	if err := state.SavePairing(hub.URL, &Pairing{DeviceToken: unenrollDeviceToken}); err != nil {
		t.Fatalf("SavePairing: %v", err)
	}
	if err := unenrollCLI(state, nil); err != nil {
		t.Fatalf("unenrollCLI: %v", err)
	}
	if *hits != 1 {
		t.Fatalf("the pairing's Hub was contacted %d times, want 1", *hits)
	}
}
