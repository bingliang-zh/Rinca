package enginetailnet

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
	"tailscale.com/types/views"
)

func TestIdleSocketFollowsOnlyConfirmedReplacement(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		client, remote := net.Pipe()
		defer remote.Close()
		original := netip.MustParseAddrPort("100.64.0.4:8443")
		var checks atomic.Int32
		tracked := followIngress(client, original, func(context.Context) (netip.AddrPort, error) {
			switch checks.Add(1) {
			case 1:
				return netip.AddrPort{}, errors.New("control plane unavailable")
			case 2:
				return original, nil
			default:
				return netip.MustParseAddrPort("100.64.0.5:8443"), nil
			}
		})
		defer tracked.Close()
		synctest.Wait()
		time.Sleep(11 * time.Second)
		synctest.Wait()
		if checks.Load() != 2 {
			t.Fatalf("unexpected checks: %d", checks.Load())
		}
		go func() { _, _ = remote.Write([]byte{'x'}) }()
		if _, err := tracked.Read(make([]byte, 1)); err != nil {
			t.Fatal("closed healthy session", err)
		}
		time.Sleep(10 * time.Second)
		synctest.Wait()
		if checks.Load() != 3 {
			t.Fatalf("watcher did not stop: %d checks", checks.Load())
		}
		if _, err := remote.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("old session still open", err)
		}
	})
}

func TestPathKindDoesNotMistakeHomeDERPForActivePath(t *testing.T) {
	p := &ipnstate.PeerStatus{Relay: "home", CurAddr: "direct-address"}
	if pathKind(p) != "direct" {
		t.Fatal("direct path classified as relay")
	}
	p.CurAddr = ""
	if pathKind(p) != "derp-candidate" {
		t.Fatal("relay availability is not proof of traffic")
	}
	p.PeerRelay = "peer"
	if pathKind(p) != "peer-relay" {
		t.Fatal("missing peer relay")
	}
}

func TestResolveDevicePeer(t *testing.T) {
	pin := DialPeer{Name: "compat-12345678-1234-4234-8234-123456789012", Tag: "tag:preview-hub"}
	node := func(tag, ip string) *ipnstate.PeerStatus {
		tags := views.SliceOf([]string{tag})
		return &ipnstate.PeerStatus{HostName: pin.Name, Tags: &tags, Online: true, TailscaleIPs: []netip.Addr{netip.MustParseAddr(ip)}}
	}
	old := node(pin.Tag, "100.64.0.4")
	other := node("tag:engine", "100.64.0.6")
	unrelated := node(pin.Tag, "100.64.0.7")
	unrelated.HostName = "compat-another"
	peers := map[key.NodePublic]*ipnstate.PeerStatus{key.NewNode().Public(): old, key.NewNode().Public(): other, key.NewNode().Public(): unrelated}
	if got, err := pin.resolve(peers, 8443); err != nil || got.String() != "100.64.0.4:8443" {
		t.Fatalf("initial: %v %v", got, err)
	}
	old.Online = false
	if _, err := pin.resolve(peers, 8443); err == nil {
		t.Fatal("used an unrelated or offline peer")
	}
	peers[key.NewNode().Public()] = node(pin.Tag, "100.64.0.5")
	if got, err := pin.resolve(peers, 8443); err != nil || got.String() != "100.64.0.5:8443" {
		t.Fatalf("replacement: %v %v", got, err)
	}
	old.Online = true
	if _, err := pin.resolve(peers, 8443); err == nil {
		t.Fatal("ambiguous peer accepted")
	}
}
