package enginetailnet

import (
	"context"
	"errors"
	"log"
	"net"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

// DialPeer is pinned at enrollment. Only consult the current pairing's
// control-plane map; never resolve this name through the host's DNS.
type DialPeer struct {
	Name string `json:"name"`
	Tag  string `json:"tag"`
}

func (p DialPeer) resolve(peers map[key.NodePublic]*ipnstate.PeerStatus, port uint16) (netip.AddrPort, error) {
	if port == 0 || !strings.HasPrefix(p.Name, "compat-") || !uuid.MatchString(strings.TrimPrefix(p.Name, "compat-")) || !strings.HasPrefix(p.Tag, "tag:") {
		return netip.AddrPort{}, ErrIdentity
	}
	var address netip.Addr
	for _, peer := range peers {
		if peer == nil || !peer.Online || peer.HostName != p.Name || peer.Tags == nil || !slices.Contains(peer.Tags.AsSlice(), p.Tag) {
			continue
		}
		for _, ip := range peer.TailscaleIPs {
			if !cgnat.Contains(ip) {
				continue
			}
			if address.IsValid() && ip != address {
				return netip.AddrPort{}, errors.New("ambiguous Hub ingress in pairing network")
			}
			address = ip
		}
	}
	if !address.IsValid() {
		return netip.AddrPort{}, errors.New("Hub ingress is not online in pairing network")
	}
	return netip.AddrPortFrom(address, port), nil
}

func (n *Node) resolveHub(ctx context.Context, peer DialPeer, port uint16) (netip.AddrPort, error) {
	client, err := n.server.LocalClient()
	if err != nil {
		return netip.AddrPort{}, err
	}
	status, err := client.Status(ctx)
	if err != nil {
		return netip.AddrPort{}, err
	}
	addr, err := peer.resolve(status.Peer, port)
	if err == nil {
		for _, p := range status.Peer {
			if p != nil && p.HostName == peer.Name && slices.Contains(p.TailscaleIPs, addr.Addr()) {
				path := pathKind(p)
				n.pathMu.Lock()
				if n.lastPath != path {
					log.Printf("device-plane hub=%s path=%s", addr.Addr(), path)
					n.lastPath = path
				}
				n.pathMu.Unlock()
				break
			}
		}
	}
	return addr, err
}

// The peer's home DERP region can be advertised even on a direct link.
func pathKind(p *ipnstate.PeerStatus) string {
	switch {
	case p.CurAddr != "":
		return "direct"
	case p.PeerRelay != "":
		return "peer-relay"
	case p.Relay != "":
		return "derp-candidate"
	default:
		return "unknown"
	}
}

// An idle WebSocket can outlive a retired IP. Wake the existing reconnect
// loop only after a unique replacement is visible in this pairing. A control
// outage or ambiguous map must not terminate an otherwise working connection.
type ingressConn struct {
	net.Conn
	once sync.Once
	stop context.CancelFunc
}

func (c *ingressConn) Close() error {
	var err error
	c.once.Do(func() { c.stop(); err = c.Conn.Close() })
	return err
}

func followIngress(conn net.Conn, original netip.AddrPort, resolve func(context.Context) (netip.AddrPort, error)) net.Conn {
	ctx, stop := context.WithCancel(context.Background())
	tracked := &ingressConn{Conn: conn, stop: stop}
	go func() {
		tick := time.NewTicker(5 * time.Second)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				check, cancel := context.WithTimeout(ctx, 3*time.Second)
				next, err := resolve(check)
				cancel()
				if err == nil && next != original {
					_ = tracked.Close()
					return
				}
			}
		}
	}()
	return tracked
}
