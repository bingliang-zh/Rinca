package compattailnet

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/ipn/store"
	"tailscale.com/types/logger"
)

// Run via deploy/tests/hub-engine-daemon-tailnet-lab.sh. Unlike the registry unit
// test, this binds and dials two real, independently authenticated Tailnets.
func TestIndependentHeadscaleTransport(t *testing.T) {
	fixture := os.Getenv("COMPAT_HEADSCALE_FIXTURE")
	if fixture == "" {
		t.Skip("requires the isolated Headscale lab")
	}
	base := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	open := func(dir string, identity Identity, filename string) *Node {
		t.Helper()
		var key string
		if filename != "" {
			contents, err := os.ReadFile(filepath.Join(fixture, filename))
			if err != nil {
				t.Fatal(err)
			}
			key = strings.TrimSpace(string(contents))
		}
		node, err := Open(ctx, filepath.Join(base, dir), identity, key)
		if err != nil {
			t.Fatalf("%s: %v", dir, err)
		}
		t.Cleanup(func() { _ = node.Close() })
		return node
	}
	listen := func(node *Node, token string) {
		t.Helper()
		listener, err := node.Listen(8192)
		if err != nil {
			t.Fatal(err)
		}
		server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if req.Header.Get("Authorization") != "Bearer "+token {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, token)
		}), ReadHeaderTimeout: time.Second}
		go func() { _ = server.Serve(listener) }()
		t.Cleanup(func() { _ = server.Close() })
	}
	request := func(node *Node, target netip.Addr, token string, want int) error {
		dst := netip.AddrPortFrom(target, 8192)
		transport := &http.Transport{DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			if address != dst.String() {
				return nil, fmt.Errorf("unexpected destination")
			}
			return node.Dial(ctx, dst)
		}, DisableKeepAlives: true}
		defer transport.CloseIdleConnections()
		client := &http.Client{Transport: transport, Timeout: 3 * time.Second}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+dst.String(), nil)
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		reply, err := client.Do(req)
		if err != nil {
			return err
		}
		defer reply.Body.Close()
		body, err := io.ReadAll(io.LimitReader(reply.Body, 100))
		if err != nil {
			return err
		}
		if reply.StatusCode != want || (want == 200 && string(body) != token) {
			return fmt.Errorf("got status %d, wanted %d for the selected pairing", reply.StatusCode, want)
		}
		return nil
	}
	require := func(node *Node, target netip.Addr, token string, want int) {
		t.Helper()
		deadline := time.Now().Add(20 * time.Second)
		for {
			err := request(node, target, token, want)
			if err == nil {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal(err)
			}
			time.Sleep(250 * time.Millisecond)
		}
	}
	a := fixtureIdentity()
	a.HeadscaleURL = "https://compat-headscale-a.test:8443"
	b := a
	b.HubID = "56311020-40a7-4128-a472-570cf9355e8a"
	b.EnrollmentID = "722d9870-7a47-479a-8a16-78c66e9b4328"
	b.HeadscaleURL = "https://compat-headscale-b.test:8443"
	deviceA := open("device-a", a, "device-a.key")
	deviceB := open("device-b", b, "device-b.key")
	if !deviceA.Ready(ctx) || !deviceB.Ready(ctx) {
		t.Fatal("the joined devices must report an online Tailnet link")
	}
	if deviceA.Address() != deviceB.Address() {
		t.Fatalf("fixture needs identical IPv4, got %s and %s", deviceA.Address(), deviceB.Address())
	}
	ip := deviceA.Address()
	listen(deviceA, "pairing-a")
	listen(deviceB, "pairing-b")
	hubIdentityA := a
	hubIdentityA.EnrollmentID = "acb9d5bd-25ea-4dc5-80ad-24df880f58a4"
	hubIdentityB := b
	hubIdentityB.EnrollmentID = "9ddca100-9a13-4608-a3f7-f1ed35dc11b8"
	hubA := open("hub-a", hubIdentityA, "hub-a.key")
	hubB := open("hub-b", hubIdentityB, "hub-b.key")
	require(hubA, ip, "pairing-a", 200)
	require(hubB, ip, "pairing-b", 200)
	require(hubA, ip, "pairing-b", 401)
	require(hubB, ip, "pairing-a", 401)
	if err := deviceA.Close(); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, "device-a")
	if saved, err := HasPersistentLogin(dir, a); err != nil || !saved {
		t.Fatalf("could not recognize a saved Headscale login: %v, %v", saved, err)
	}
	state, err := store.NewFileStore(logger.Discard, filepath.Join(dir, "tailscaled.state"))
	if err != nil {
		t.Fatal(err)
	}
	// Reproduce the persistent state between writing the authenticated
	// profile/preferences and making it current.
	if err := state.WriteState(ipn.CurrentProfileStateKey, nil); err != nil {
		t.Fatal(err)
	}
	if saved, err := HasPersistentLogin(dir, a); err != nil || !saved {
		t.Fatalf("interrupted Headscale profile selection did not recover: %v, %v", saved, err)
	}
	if err := ResetPartialLogin(dir, a); err == nil {
		t.Fatal("complete login was eligible for replacement")
	}
	if err := request(hubA, ip, "pairing-b", 200); err == nil {
		t.Fatal("offline Tailnet reached the other pairing")
	}
	require(hubB, ip, "pairing-b", 200)
	resumed := open("device-a", a, "")
	if resumed.Address() != ip {
		t.Fatalf("lost persistent Tailnet address on restart: %s", resumed.Address())
	}
	listen(resumed, "pairing-a")
	require(hubA, ip, "pairing-a", 200)
	t.Logf("independent Headscale transports used identical device IPv4 %s without fallback", ip)
}
