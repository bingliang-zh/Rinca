package enginetailnet

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"
)

type fixtureNode struct{ listener net.Listener }

func (n fixtureNode) Address() netip.Addr                 { return netip.MustParseAddr("100.64.0.2") }
func (n fixtureNode) Listen(uint16) (net.Listener, error) { return n.listener, nil }
func (n fixtureNode) Close() error                        { return n.listener.Close() }

// DialDevicePlane on the plain fixture never joined: like a node still
// joining, it refuses rather than pretending a route exists.
func (n fixtureNode) DialDevicePlane(context.Context, netip.AddrPort, *DialPeer) (net.Conn, error) {
	return nil, ErrNoNode
}

// dialNode stands for a joined node whose DialDevicePlane tunnels to a fixed
// local listener, exactly as tsnet tunnels to a tailnet destination.
type dialNode struct {
	fixtureNode
	tunnel net.Conn
}

func (n dialNode) DialDevicePlane(context.Context, netip.AddrPort, *DialPeer) (net.Conn, error) {
	client, server := net.Pipe()
	go func() {
		defer n.tunnel.Close()
		_, _ = io.Copy(n.tunnel, server)
	}()
	return client, nil
}

func TestRegistryIsolatesIdenticalAddressesAndStopsOnlySelectedPairing(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	a := fixtureIdentity()
	b := a
	b.HubID = "56311020-40a7-4128-a472-570cf9355e8a"
	b.EnrollmentID = "722d9870-7a47-479a-8a16-78c66e9b4328"
	b.HeadscaleURL = "https://other.example.test"
	registry := NewRegistry()
	listeners := make(map[string]net.Listener)
	for _, identity := range []Identity{a, b} {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		listeners[identity.HubID] = listener
	}
	registry.openNode = func(_ context.Context, _ string, id Identity, _ string) (pairingNode, error) {
		return fixtureNode{listeners[id.HubID]}, nil
	}
	run := func(id Identity, token string) <-chan error {
		ready := make(chan netip.Addr, 1)
		finished := make(chan error, 1)
		go func() {
			finished <- registry.Serve(ctx, "", id, "", http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Header.Get("Authorization") != "Bearer "+token {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				w.WriteHeader(http.StatusNoContent)
			}), func(ip netip.Addr) error { ready <- ip; return nil })
		}()
		select {
		case ip := <-ready:
			if ip.String() != "100.64.0.2" {
				t.Fatalf("wrong fixture address: %v", ip)
			}
		case err := <-finished:
			t.Fatalf("pairing rejected: %v", err)
		case <-ctx.Done():
			t.Fatal("listener did not become ready")
		}
		return finished
	}
	aDone := run(a, "first")
	bDone := run(b, "second")
	if err := registry.Serve(ctx, "", a, "", http.NotFoundHandler(), func(netip.Addr) error { return nil }); !errors.Is(err, ErrPairingActive) {
		t.Fatalf("duplicate pairing accepted: %v", err)
	}
	wrong := a
	wrong.EnrollmentID = b.EnrollmentID
	if err := registry.Stop(ctx, wrong); !errors.Is(err, ErrIdentity) {
		t.Fatalf("stopped the wrong enrollment: %v", err)
	}

	request := func(id Identity, token string, want int) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+listeners[id.HubID].Addr().String(), nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		reply, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer reply.Body.Close()
		if reply.StatusCode != want {
			t.Fatalf("got %d, want %d", reply.StatusCode, want)
		}
	}
	request(a, "first", 204)
	request(a, "second", 401)
	request(b, "first", 401)
	request(b, "second", 204)
	if err := registry.Stop(ctx, a); err != nil {
		t.Fatal(err)
	}
	if err := <-aDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected shutdown: %v", err)
	}
	request(b, "second", 204)
	if err := registry.Stop(ctx, b); err != nil {
		t.Fatal(err)
	}
	if err := <-bDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("unexpected shutdown: %v", err)
	}
}

// TestRegistryDialRoutesDeviceRequestsThroughTheJoinedNode pins the steady-
// state rule of spec 63: after redeem, device-plane requests reach the Hub
// through the pairing's own node — before the node exists the request fails
// (retryable), never through another transport.
func TestRegistryDialRoutesDeviceRequestsThroughTheJoinedNode(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	identity := fixtureIdentity()
	registry := NewRegistry()
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/fleet/device/transports" {
			http.NotFound(w, req)
			return
		}
		_, _ = w.Write([]byte("dialled"))
	}))
	defer hub.Close()
	registry.openNode = func(_ context.Context, _ string, id Identity, _ string) (pairingNode, error) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return nil, err
		}
		tunnel, err := net.Dial("tcp", hub.Listener.Addr().String())
		if err != nil {
			return nil, err
		}
		return dialNode{fixtureNode{listener}, tunnel}, nil
	}
	if _, err := registry.Dial(ctx, identity.HubID, netip.MustParseAddrPort("100.64.9.9:443"), nil); !errors.Is(err, ErrNoNode) {
		t.Fatalf("dial before join must fail retryably, got %v", err)
	}
	finished := make(chan error, 1)
	go func() {
		finished <- registry.Serve(ctx, "", identity, "", http.NotFoundHandler(), func(netip.Addr) error { return nil })
	}()
	deadline := time.After(3 * time.Second)
	for {
		if _, err := registry.Dial(ctx, identity.HubID, netip.MustParseAddrPort("100.64.9.9:443"), nil); err == nil {
			break
		} else if !errors.Is(err, ErrNoNode) {
			t.Fatalf("dial after join: %v", err)
		}
		select {
		case <-deadline:
			t.Fatal("dial never routed through the joined node")
		case <-time.After(20 * time.Millisecond):
		}
	}
	if err := registry.Stop(ctx, identity); err != nil {
		t.Fatal(err)
	}
	<-finished
}
