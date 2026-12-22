package enginetailnet

// Tailnet policy semantics for the Hub-rendered document (spec 63). Unlike
// TestIndependentHeadscaleTransport (which proves the transport works on an
// open policy), this installs the real renderer output and checks the exact
// port-scoped reachability matrix it promises: devices reach the Hub only on
// its default HTTP device port :80, the Hub reaches engines only on the
// inference port :8192, engine↔engine stays open inside the shared
// Hub-global trust domain, and everything else is denied — for both the
// CGNAT (IPv4) and ULA (IPv6) families. Run via
// deploy/tests/engine-daemon-tailnet.test.sh.

import (
	"context"
	"fmt"
	"io"
	"net/netip"
	"os"
	"strings"
	"testing"
	"time"
)

func TestRenderedPolicyIsolation(t *testing.T) {
	if os.Getenv("POLICY_FIXTURE") == "" {
		t.Skip("requires the isolated Headscale lab with the rendered policy")
	}
	base := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	root := os.Getenv("POLICY_FIXTURE")
	open := func(name, keyFile string) *Node {
		t.Helper()
		key, err := os.ReadFile(root + "/" + keyFile)
		if err != nil {
			t.Fatal(err)
		}
		identity := fixtureIdentity()
		identity.HeadscaleURL = fmt.Sprintf("https://%s", os.Getenv("POLICY_HEADSCALE_DNS"))
		identity.EnrollmentID = policyUUID(name)
		node, err := Open(ctx, base+"/"+name, identity, strings.TrimSpace(string(key)))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		t.Cleanup(func() { _ = node.Close() })
		return node
	}
	// engine-a and engine-b join under tag:engine, fleet-a under the policy's
	// single fleet tag, hub-a under tag:hub (the lab stamps every key with the
	// tag the Hub renderer derived; fleet tags never come from names).
	engineA := open("engine-a", "policy-engine-a.key")
	engineB := open("engine-b", "policy-engine-b.key")
	fleetA := open("fleet-a", "policy-fleet-a.key")
	hubA := open("hub-a", "policy-hub.key")
	for _, node := range []*Node{engineA, engineB, fleetA, hubA} {
		if !node.Ready(ctx) {
			t.Fatal("every joined node must report an online Tailnet link")
		}
	}
	const hubPort = 80 // Keep this as an independent assertion of the rendered default.
	// Serve :80 (Hub device port) and :8192 (engine data plane) on every
	// tailnet address (v4 and v6), so each expectation is port-scoped.
	for _, node := range []*Node{engineA, engineB, fleetA, hubA} {
		listen := func(node *Node) {
			t.Helper()
			local, err := node.server.LocalClient()
			if err != nil {
				t.Fatal(err)
			}
			status, err := local.Status(ctx)
			if err != nil || status.Self == nil {
				t.Fatalf("status: %v", err)
			}
			if len(status.Self.TailscaleIPs) < 2 {
				t.Fatalf("%s needs both a v4 and a v6 tailnet address, got %v", "node", status.Self.TailscaleIPs)
			}
			for _, address := range status.Self.TailscaleIPs {
				for _, port := range []uint16{hubPort, 8192} {
					listener, err := node.server.Listen("tcp", netip.AddrPortFrom(address, port).String())
					if err != nil {
						t.Fatalf("listen %s:%d: %v", address, port, err)
					}
					go func() {
						for {
							conn, err := listener.Accept()
							if err != nil {
								return
							}
							go func() { _, _ = io.WriteString(conn, "ok\n"); _ = conn.Close() }()
						}
					}()
					t.Cleanup(func() { _ = listener.Close() })
				}
			}
		}
		listen(node)
	}
	// Raw tsnet dials: this suite proves the rendered policy document, so
	// both probe ports go through the tailnet directly. Production wrappers
	// (Node.Dial for :8192, DialDevicePlane for the published device port)
	// add their own port contracts and are covered by the engine and fleet
	// auth-on suites.
	dial := func(node *Node, target netip.Addr, port uint16) error {
		dialCtx, cancelDial := context.WithTimeout(ctx, 3*time.Second)
		defer cancelDial()
		conn, err := node.server.Dial(dialCtx, "tcp", netip.AddrPortFrom(target, port).String())
		if err != nil {
			return err
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
		body, err := io.ReadAll(io.LimitReader(conn, 4))
		if err != nil {
			return err
		}
		if strings.TrimSpace(string(body)) != "ok" {
			return fmt.Errorf("unexpected reply %q", body)
		}
		return nil
	}
	// Denied flows drop packets, so only timeouts/refusals should surface.
	// Allowed flows retry a little because a first dial can race route
	// advertisement.
	require := func(name string, from, to *Node, port uint16, family func(netip.Addr) bool, want bool) {
		t.Helper()
		var lastErr error
		for attempt := 0; attempt < 6; attempt++ {
			lastErr = dial(from, firstAddress(t, to, family), port)
			if lastErr == nil == want {
				return
			}
			if !want {
				// Denied packets drop silently, so one short bounded
				// timeout is enough to prove the denial.
				if attempt >= 1 {
					break
				}
			}
			time.Sleep(750 * time.Millisecond)
		}
		if want {
			t.Errorf("%s: allowed dial failed: %v", name, lastErr)
		} else if lastErr == nil {
			t.Errorf("%s: dial reached :%d, want denial", name, port)
		}
	}
	v4 := func(a netip.Addr) bool { return a.Is4() }
	v6 := func(a netip.Addr) bool { return a.Is6() }
	for _, family := range []struct {
		name string
		want func(netip.Addr) bool
	}{{"v4", v4}, {"v6", v6}} {
		require("engine→engine :8192 "+family.name, engineA, engineB, 8192, family.want, true)
		require("hub→engine :8192 "+family.name, hubA, engineA, 8192, family.want, true)
		require("hub→engine :80 is denied "+family.name, hubA, engineA, hubPort, family.want, false)
		require("hub→fleet :8192 is denied "+family.name, hubA, fleetA, 8192, family.want, false)
		require("engine→hub :80 "+family.name, engineA, hubA, hubPort, family.want, true)
		require("engine→hub :8192 is denied "+family.name, engineA, hubA, 8192, family.want, false)
		require("engine→fleet is denied "+family.name, engineA, fleetA, 8192, family.want, false)
		require("fleet→engine is denied "+family.name, fleetA, engineA, 8192, family.want, false)
		require("fleet→hub :80 "+family.name, fleetA, hubA, hubPort, family.want, true)
		require("fleet→hub :8192 is denied "+family.name, fleetA, hubA, 8192, family.want, false)
	}
}

func tailscaleIPs(t *testing.T, node *Node, family func(netip.Addr) bool) []netip.Addr {
	t.Helper()
	local, err := node.server.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	status, err := local.Status(context.Background())
	if err != nil || status.Self == nil {
		t.Fatalf("status: %v", err)
	}
	var addresses []netip.Addr
	for _, address := range status.Self.TailscaleIPs {
		if family(address) {
			addresses = append(addresses, address)
		}
	}
	return addresses
}

func firstAddress(t *testing.T, node *Node, family func(netip.Addr) bool) netip.Addr {
	t.Helper()
	addresses := tailscaleIPs(t, node, family)
	if len(addresses) == 0 {
		t.Fatal("node has no address in the requested family")
	}
	return addresses[0]
}

// policyUUID keeps distinct stable identities per lab node name.
func policyUUID(name string) string {
	const digits = "0123456789abcdef"
	sum := byte(0)
	for _, char := range name {
		sum += byte(char)
	}
	suffix := []byte{digits[sum&15], digits[(sum>>4)&15]}
	return fmt.Sprintf("0e5a5a00-0000-4000-8000-%s00000000%s", string(suffix), "00000000")[:36]
}
