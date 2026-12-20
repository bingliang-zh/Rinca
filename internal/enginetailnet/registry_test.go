package enginetailnet

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"testing"
	"time"
)

type fixtureNode struct{ listener net.Listener }

func (n fixtureNode) Address() netip.Addr                 { return netip.MustParseAddr("100.64.0.2") }
func (n fixtureNode) Listen(uint16) (net.Listener, error) { return n.listener, nil }
func (n fixtureNode) Close() error                        { return n.listener.Close() }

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
