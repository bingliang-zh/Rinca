package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
)

func TestFreshCommandPreservesManagedPairing(t *testing.T) {
	id := enginetailnet.Identity{HubID: "11111111-1111-4111-8111-111111111111", EnrollmentID: "22222222-2222-4222-8222-222222222222", BootstrapURL: "https://hub.test", HeadscaleURL: "https://hs.test"}
	dir := filepath.Join(t.TempDir(), id.HubID)
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	previous := managedBootstrap{Manifest: pairingManifest{Identity: id}, DeviceName: "device"}
	put := func(name string, value any) {
		body, _ := json.Marshal(value)
		if err := writePrivate(filepath.Join(dir, name), body); err != nil {
			t.Fatal(err)
		}
	}
	put("bootstrap.json", previous)
	put(pairingManifestName, previous.Manifest)
	next := previous
	next.Manifest.Identity.EnrollmentID = "33333333-3333-4333-8333-333333333333"
	token := strings.Repeat("a", 22)
	if err := stageManagedPairing(next, dir, token); err == nil {
		t.Fatal("pending checkpoint taken over")
	}
	state := enrollState{DeviceToken: strings.Repeat("b", 43), DialURL: "http://100.64.0.1"}
	put("enrollment.json", state)
	for _, field := range []string{"origin", "control"} {
		other := next
		if field == "origin" {
			other.Manifest.Identity.BootstrapURL = "https://other.test"
		} else {
			other.Manifest.Identity.HeadscaleURL = "https://other.test"
		}
		if err := stageManagedPairing(other, dir, token); err == nil {
			t.Fatal("accepted changed " + field)
		}
	}
	if err := stageManagedPairing(next, dir, token); err != nil {
		t.Fatal(err)
	}
	if got, err := readPairingManifest(dir); err != nil || got != previous.Manifest {
		t.Fatal("replaced original pairing")
	}
}
