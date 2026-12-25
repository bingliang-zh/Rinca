package enginetailnet

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"sync"
	"time"
)

var ErrPairingActive = errors.New("a pairing is already opening or active for this Hub")
var ErrNoNode = errors.New("the pairing has no joined node yet")

type pairingNode interface {
	Address() netip.Addr
	Listen(uint16) (net.Listener, error)
	DialDevicePlane(context.Context, netip.AddrPort, *DialPeer) (net.Conn, error)
	Close() error
}

type activePairing struct {
	identity Identity
	cancel   context.CancelFunc
	done     chan struct{}
	node     pairingNode
}

// Registry owns the listeners of one shared Compat runtime. Authentication
// is a property of the supplied listener-specific handler, never of an IP
// or a request header that claims to identify a pairing.
type Registry struct {
	mu       sync.Mutex
	pairings map[string]*activePairing
	openNode func(context.Context, string, Identity, string) (pairingNode, error)
}

func NewRegistry() *Registry {
	return &Registry{
		pairings: make(map[string]*activePairing),
		openNode: func(ctx context.Context, dir string, id Identity, authKey string) (pairingNode, error) {
			return Open(ctx, dir, id, authKey)
		},
	}
}

// Serve reserves a Hub before opening its transport and keeps the reservation
// until every listener and node resource is closed. Parent cancellation stops
// only this pairing. ready runs after its TCP listener exists.
func (r *Registry) Serve(parent context.Context, stateDir string, id Identity, key string, handler http.Handler, ready func(netip.Addr) error) error {
	if !id.Valid() || handler == nil || ready == nil {
		return ErrIdentity
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	pair := &activePairing{identity: id, cancel: cancel, done: make(chan struct{})}
	r.mu.Lock()
	if r.pairings[id.HubID] != nil {
		r.mu.Unlock()
		return ErrPairingActive
	}
	r.pairings[id.HubID] = pair
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.pairings, id.HubID)
		close(pair.done)
		r.mu.Unlock()
	}()

	join, stopJoining := context.WithTimeout(ctx, 45*time.Second)
	node, err := r.openNode(join, stateDir, id, key)
	stopJoining()
	if err != nil {
		return err
	}
	defer node.Close()
	r.mu.Lock()
	pair.node = node
	r.mu.Unlock()
	listener, err := node.Listen(8192)
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := ready(node.Address()); err != nil {
		return err
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	stopServer := context.AfterFunc(ctx, func() { _ = server.Close() })
	defer stopServer()
	err = server.Serve(listener)
	if errors.Is(err, http.ErrServerClosed) && ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

// Dial routes a Tailnet connection through the active pairing's node, for
// that pairing's own processes: the device-plane requests the daemon pins to
// the dial address the Hub published at redeem (spec 63). A pairing whose
// node has not joined yet answers with an error the caller is expected to
// retry, never falling back to another transport.
func (r *Registry) Dial(ctx context.Context, hubID string, dst netip.AddrPort, peer *DialPeer) (net.Conn, error) {
	r.mu.Lock()
	var node pairingNode
	if pair := r.pairings[hubID]; pair != nil {
		node = pair.node
	}
	r.mu.Unlock()
	if node == nil {
		return nil, ErrNoNode
	}
	return node.DialDevicePlane(ctx, dst, peer)
}

// Stop only stops the exact enrolled pairing and waits for resource cleanup.
func (r *Registry) Stop(ctx context.Context, id Identity) error {
	r.mu.Lock()
	pair := r.pairings[id.HubID]
	r.mu.Unlock()
	if pair == nil {
		return nil
	}
	if pair.identity != id {
		return ErrIdentity
	}
	pair.cancel()
	select {
	case <-pair.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
