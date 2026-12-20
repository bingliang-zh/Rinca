package enginetailnet

import (
	"context"
	"encoding/json"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"testing"

	"tailscale.com/ipn"
	"tailscale.com/ipn/store"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
	"tailscale.com/types/persist"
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

// TestPersistentLoginSurvivesAnEmptyStableNodeID pins the Headscale 0.29
// payload shape: control registers the node but stores an empty
// tailcfg.StableNodeID in the persisted prefs. The node key is the login;
// an absent StableNodeID must never invalidate a complete local login,
// while a stamped one must still fence the pairing (Tailscale HEADS).
func TestPersistentLoginSurvivesAnEmptyStableNodeID(t *testing.T) {
	identity := fixtureIdentity()
	dir := filepath.Join(t.TempDir(), "node")
	if err := pin(dir, identity); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "tailscaled.state")
	state, err := store.NewFileStore(logger.Discard, path)
	if err != nil {
		t.Fatal(err)
	}
	persist := &persist.Persist{PrivateNodeKey: key.NewNode()}
	persistOld := *persist
	persistOld.PrivateNodeKey = key.NewNode()
	persist.OldPrivateNodeKey = persistOld.PrivateNodeKey
	prefs := ipn.NewPrefs()
	prefs.ControlURL = identity.HeadscaleURL
	prefs.Persist = persist
	profile := ipn.LoginProfile{
		ID: "abcd", Key: "profile-abcd", ControlURL: identity.HeadscaleURL,
		NodeID: "42",
	}
	raw, err := json.Marshal(map[string]ipn.LoginProfile{string(profile.ID): profile})
	if err != nil {
		t.Fatal(err)
	}
	if err := state.WriteState(ipn.KnownProfilesStateKey, raw); err != nil {
		t.Fatal(err)
	}
	if err := state.WriteState(ipn.StateKey(profile.Key), prefs.ToBytes()); err != nil {
		t.Fatal(err)
	}
	if err := state.WriteState(ipn.CurrentProfileStateKey, []byte(profile.Key)); err != nil {
		t.Fatal(err)
	}
	if saved, err := HasPersistentLogin(dir, identity); err != nil || !saved {
		t.Fatalf("a 0.29 login without a StableNodeID was rejected: saved=%v err=%v", saved, err)
	}
	// A control plane that DID stamp a StableNodeID keeps the cross-check:
	// prefs carrying a different one are not this pairing's login.
	stamped := *persist
	stamped.NodeID = "7"
	prefs.Persist = &stamped
	if err := state.WriteState(ipn.StateKey(profile.Key), prefs.ToBytes()); err != nil {
		t.Fatal(err)
	}
	if saved, err := HasPersistentLogin(dir, identity); saved || !errors.Is(err, ErrIdentity) {
		t.Fatalf("a mismatched StableNodeID was accepted: saved=%v err=%v", saved, err)
	}
}
