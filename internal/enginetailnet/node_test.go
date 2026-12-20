package enginetailnet

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

func fixtureIdentity() Identity {
	return Identity{
		HubID: "c0c6c4c4-b099-4d26-9c0c-efa40e24c218", EnrollmentID: "eb1c2149-c152-4f84-8144-1267c366b1de",
		BootstrapURL: "https://hub.example.test", HeadscaleURL: "https://headscale.example.test:443",
	}
}

func TestPinIsStableAndRefusesToRetarget(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "node")
	identity := fixtureIdentity()
	if err := pin(dir, identity); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, "compat-identity.json"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("private identity: %v, %v", info, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "tailscaled.state"), []byte("fixture state"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pin(dir, identity); err != nil {
		t.Fatalf("same pairing could not reuse its state: %v", err)
	}
	for _, change := range []func(*Identity){
		func(i *Identity) { i.BootstrapURL = "https://10.0.0.2" },
		func(i *Identity) { i.HeadscaleURL = "https://headscale.example.test:8443" },
		func(i *Identity) { i.EnrollmentID = i.HubID },
		func(i *Identity) { i.HubID = i.EnrollmentID },
	} {
		candidate := identity
		change(&candidate)
		if err := pin(dir, candidate); !errors.Is(err, ErrIdentity) {
			t.Fatalf("changed pairing was allowed to reuse the node state: %v", err)
		}
	}
}

func TestRefuseUnpinnedStateOrAnIndirectDirectory(t *testing.T) {
	root := t.TempDir()
	old := filepath.Join(root, "old")
	if err := os.Mkdir(old, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "tailscaled.state"), []byte("fixture state"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := pin(old, fixtureIdentity()); !errors.Is(err, ErrIdentity) {
		t.Fatalf("unpinned state was accepted: %v", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(old, link); err != nil {
		t.Fatal(err)
	}
	if err := pin(link, fixtureIdentity()); err == nil {
		t.Fatal("symlink used as a private state directory")
	}
}

func TestRejectUntrustedOriginsAndOffTailnetDialBeforeNetworking(t *testing.T) {
	for _, origin := range []string{"http://100.64.0.1", "https://user:secret@headscale.example.test", "https://headscale.example.test/path", "https://headscale.example.test?x=1"} {
		identity := fixtureIdentity()
		identity.HeadscaleURL = origin
		if identity.Valid() {
			t.Fatalf("accepted control origin %q", origin)
		}
	}
	for _, address := range []string{"192.168.1.4:8192", "127.0.0.1:8192", "100.64.0.1:443", "[::1]:8192"} {
		// No server is initialized: a dial attempt would panic here.
		if _, err := new(Node).Dial(context.Background(), netip.MustParseAddrPort(address)); err == nil {
			t.Fatalf("accepted invalid pairing destination %q", address)
		}
	}
}
