package enginetailnet

// Tailnet policy semantics for the Hub-rendered document (spec 63). Unlike
// TestIndependentHeadscaleTransport (which proves the transport works on an
// open policy), this installs the real renderer output and checks the exact
// reachability matrix it promises: engine↔engine on :8192 (the shared
// Hub-global trust domain), hub→engine:8192, and denial in every other
// direction — for both the CGNAT (IPv4) and ULA (IPv6) families. Run via
// deploy/tests/engine-daemon-tailnet-lab.sh.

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
	// Serve :8192 on every tailnet address (v4 and v6).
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
				listener, err := node.server.Listen("tcp", netip.AddrPortFrom(address, 8192).String())
				if err != nil {
					t.Fatalf("listen %s: %v", address, err)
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
		listen(node)
	}
	dial := func(node *Node, target netip.Addr) error {
		dialCtx, cancelDial := context.WithTimeout(ctx, 3*time.Second)
		defer cancelDial()
		conn, err := node.Dial(dialCtx, netip.AddrPortFrom(target, 8192))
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
	require := func(name string, from, to *Node, family func(netip.Addr) bool, want bool) {
		t.Helper()
		var lastErr error
		for attempt := 0; attempt < 6; attempt++ {
			lastErr = dial(from, firstAddress(t, to, family))
			if lastErr == nil == want {
				return
			}
			time.Sleep(750 * time.Millisecond)
		}
		if want {
			t.Errorf("%s: allowed dial failed: %v", name, lastErr)
		} else if lastErr == nil {
			t.Errorf("%s: cross-tag dial reached :8192, want denial", name)
		}
	}
	v4 := func(a netip.Addr) bool { return a.Is4() }
	v6 := func(a netip.Addr) bool { return a.Is6() }
	for _, family := range []struct {
		name string
		want func(netip.Addr) bool
	}{{"v4", v4}, {"v6", v6}} {
		require("engine→engine "+family.name, engineA, engineB, family.want, true)
		require("hub→engine "+family.name, hubA, engineA, family.want, true)
		require("engine→hub "+family.name, engineA, hubA, family.want, true)
		require("engine→fleet is denied "+family.name, engineA, fleetA, family.want, false)
		require("fleet→engine is denied "+family.name, fleetA, engineA, family.want, false)
		require("fleet→hub is allowed "+family.name, fleetA, hubA, family.want, true)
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
