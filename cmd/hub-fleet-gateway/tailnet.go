// The pairing's embedded tailnet node (spec 63): every auth-on Hub pairing gets
// its own userspace tailnet node, opened with the shared engine tailnet
// implementation and stored under the Gateway's own state directory. The host's
// Tailscale client is never installed, consulted, or touched, and N pairings
// mean N simultaneous independent identities.
//
// Enroll joins with the Hub-issued single-use key; `run` resumes the saved
// login (or the admission the install left behind) and routes every
// device-surface request through the node, pinned to the dial address the Hub
// published at redeem. A tailnet outage means the dial backs off; there is no
// public-network fallback.

package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"sync"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/enginetailnet"
	"github.com/bingliangWithBots/ai-proxy-hub/internal/fleetgateway"
)

// tailnetService owns this Gateway's embedded nodes, one per Hub pairing.
type tailnetService struct {
	state *State

	mu    sync.Mutex
	nodes map[string]*enginetailnet.Node
}

// newStateNode binds the embedded-node service to the Gateway state directory.
func newStateNode(state *State) *tailnetService {
	return &tailnetService{state: state, nodes: map[string]*enginetailnet.Node{}}
}

// Join brings one pairing's embedded node online with a Hub-issued admission
// key. It also stamps the pairing with the stable node identity the Gateway
// persists, so the node keeps its identity across restarts and re-enrollments.
func (s *tailnetService) Join(ctx context.Context, pairing *Pairing, key string) (netip.Addr, error) {
	if pairing == nil || pairing.HeadscaleURL == "" {
		return netip.Addr{}, errors.New("the pairing has no tailnet admission")
	}
	stampIdentity(pairing)
	identity, err := pairing.tailnetIdentity()
	if err != nil {
		return netip.Addr{}, err
	}
	// enginetailnet.pin creates the node-state directory itself but not its
	// parents; the pairing directory needs to exist first.
	if err := os.MkdirAll(s.state.PairingDir(pairing.HubID), 0o700); err != nil {
		return netip.Addr{}, err
	}
	node, err := enginetailnet.Open(ctx, s.state.TailnetDir(pairing.HubID), identity, key)
	if err != nil {
		return netip.Addr{}, err
	}
	s.remember(pairing.HubID, node)
	return node.Address(), nil
}

// Close releases every embedded node.
func (s *tailnetService) Close() {
	s.mu.Lock()
	nodes := s.nodes
	s.nodes = map[string]*enginetailnet.Node{}
	s.mu.Unlock()
	for _, node := range nodes {
		_ = node.Close()
	}
}

func (s *tailnetService) remember(hubID string, node *enginetailnet.Node) {
	s.mu.Lock()
	if previous, exists := s.nodes[hubID]; exists && previous != node {
		_ = previous.Close()
	}
	s.nodes[hubID] = node
	s.mu.Unlock()
}

func (s *tailnetService) get(hubID string) *enginetailnet.Node {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.nodes[hubID]
}

// Route returns the dialer that reaches one pairing's Hub device surface, or a
// nil dialer when the pairing is plain (auth-off): the LAN carries device
// traffic directly there (spec 63 mode binding).
func (s *tailnetService) Route(ctx context.Context, pairing *Pairing) (fleetgateway.TailnetDial, error) {
	if !pairing.managed() {
		return nil, nil
	}
	destination, err := dialAddrPort(pairing.DialURL)
	if err != nil {
		return nil, err
	}
	identity, err := pairing.tailnetIdentity()
	if err != nil {
		return nil, err
	}
	node := s.get(pairing.HubID)
	if node == nil {
		key := strings.TrimSpace(pairing.JoinKey)
		if err := os.MkdirAll(s.state.PairingDir(pairing.HubID), 0o700); err != nil {
			return nil, err
		}
		resumed, err := enginetailnet.HasPersistentLogin(s.state.TailnetDir(pairing.HubID), identity)
		if err != nil {
			return nil, err
		}
		if resumed {
			key = ""
		} else if key == "" {
			return nil, errors.New("the pairing node has no saved admission")
		}
		opened, err := enginetailnet.Open(ctx, s.state.TailnetDir(pairing.HubID), identity, key)
		if err != nil {
			return nil, err
		}
		s.remember(pairing.HubID, opened)
		node = opened
	}
	return func(dialCtx context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" {
			return nil, errors.New("a pairing node routes device traffic over TCP only")
		}
		return node.DialDevicePlane(dialCtx, destination)
	}, nil
}

// DeviceTransport is the enroll-time device route: the production pairing
// client reaches its dial address through the node's TCP dialer, plain HTTP
// transport mechanics otherwise (the dial address is always plain http on
// the tailnet; WireGuard carries the encryption).
func (s *tailnetService) DeviceTransport(ctx context.Context, pairing *Pairing) (http.RoundTripper, error) {
	dial, err := s.Route(ctx, pairing)
	if err != nil {
		return nil, err
	}
	if dial == nil {
		return nil, nil
	}
	return &http.Transport{DialContext: dial}, nil
}

// dialAddrPort parses the literal tailnet dial address the Hub published.
func dialAddrPort(dialURL string) (netip.AddrPort, error) {
	address, err := url.Parse(strings.TrimRight(dialURL, "/"))
	if err != nil {
		return netip.AddrPort{}, err
	}
	port := address.Port()
	if port == "" {
		if address.Scheme == "http" || address.Scheme == "ws" {
			port = "80"
		} else {
			port = "443"
		}
	}
	var parsed uint16
	if _, err := fmt.Sscanf(port, "%d", &parsed); err != nil || parsed == 0 {
		return netip.AddrPort{}, fmt.Errorf("the Hub dial address publishes no usable port")
	}
	literal, err := netip.ParseAddr(address.Hostname())
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("the Hub dial address %q is not a literal tailnet address", address.Host)
	}
	return netip.AddrPortFrom(literal, parsed), nil
}

// tailnetIdentity is the pairing's stable embedded-node identity. The Gateway
// mints the identifiers itself because the fleet enrollment surface publishes
// only the device token and dial address (spec 62); they are not credentials,
// just the name the node's private state is pinned to.
func (p *Pairing) tailnetIdentity() (enginetailnet.Identity, error) {
	identity := enginetailnet.Identity{
		HubID: p.HubID, EnrollmentID: p.EnrollmentID,
		BootstrapURL: p.bootstrapURL(), HeadscaleURL: p.HeadscaleURL,
	}
	if !identity.Valid() {
		return identity, errors.New("the pairing has no usable embedded-node identity")
	}
	return identity, nil
}

// bootstrapURL is the pair's Hub origin as the node's bootstrap reference.
func (p *Pairing) bootstrapURL() string {
	if p.BootstrapURL != "" {
		return p.BootstrapURL
	}
	return p.DialURL
}

// stampIdentity gives a pairing its permanent node identifiers.
func stampIdentity(pairing *Pairing) {
	if pairing.HubID == "" {
		pairing.HubID = newUUID()
	}
	if pairing.EnrollmentID == "" {
		pairing.EnrollmentID = newUUID()
	}
}

// newUUID is a random (v4) identifier for the pairing's node state.
func newUUID() string {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return "00000000-0000-4000-8000-000000000000"
	}
	random[6] = (random[6] & 0x0f) | 0x40
	random[8] = (random[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", random[0:4], random[4:6], random[6:8], random[8:10], random[10:16])
}

var _ = strings.TrimSpace
