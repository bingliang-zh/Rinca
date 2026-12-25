package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
)

func TestManagedReenrollReplacesOnlySameOrigin(t *testing.T) {
	const current = "11111111-1111-4111-8111-111111111111"
	const previous = "22222222-2222-4222-8222-222222222222"
	const unrelated = "33333333-3333-4333-8333-333333333333"
	for _, oldID := range []string{current, previous} {
		t.Run(oldID, func(t *testing.T) {
			root := t.TempDir()
			if err := os.Chmod(root, 0o700); err != nil {
				t.Fatal(err)
			}
			bootstrap := func(id, enrollment, origin string) managedBootstrap {
				return managedBootstrap{Manifest: pairingManifest{Identity: enginetailnet.Identity{
					HubID: id, EnrollmentID: enrollment, BootstrapURL: origin, HeadscaleURL: "https://tailnet.example",
				}}, DeviceName: "device"}
			}
			seed := func(dir string, state managedBootstrap) error {
				if err := os.Mkdir(dir, 0o700); err != nil {
					return err
				}
				data, err := json.Marshal(state)
				if err != nil {
					return err
				}
				if err := writePrivate(filepath.Join(dir, "bootstrap.json"), data); err != nil {
					return err
				}
				data, err = json.Marshal(state.Manifest)
				if err != nil {
					return err
				}
				return writePrivate(filepath.Join(dir, pairingManifestName), data)
			}
			old := filepath.Join(root, oldID)
			other := filepath.Join(root, unrelated)
			path := filepath.Join(root, current)
			newPairing := bootstrap(current, unrelated, "https://preview.example")
			if err := seed(old, bootstrap(oldID, previous, "https://preview.example")); err != nil {
				t.Fatal(err)
			}
			if err := seed(other, bootstrap(unrelated, current, "https://matrix.example")); err != nil {
				t.Fatal(err)
			}
			unchanged, _ := os.ReadFile(filepath.Join(other, "bootstrap.json"))
			if err := replaceManagedPairing(newPairing, path, func(string) error { return errors.New("admission rejected") }); err == nil {
				t.Fatal("accepted failed admission")
			}
			if m, err := readPairingManifest(old); err != nil || m.Identity.EnrollmentID != previous {
				t.Fatalf("failed admission changed old pairing: %v", err)
			}
			unlock, err := tryPairingLock(old)
			if err != nil {
				t.Fatal(err)
			}
			paused := make(chan bool, 1)
			go func() {
				defer unlock()
				for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
					if pairingReplacing(old) {
						paused <- true
						return
					}
				}
				paused <- false
			}()
			if err := replaceManagedPairing(newPairing, path, func(dir string) error { return seed(dir, newPairing) }); err != nil {
				t.Fatal(err)
			}
			if !<-paused {
				t.Fatal("replacement did not pause the running pairing")
			}
			if m, err := readPairingManifest(path); err != nil || m != newPairing.Manifest {
				t.Fatalf("replacement not published: %v", err)
			}
			if old != path {
				if _, err := os.Stat(old); !os.IsNotExist(err) {
					t.Fatalf("old Hub instance remains: %v", err)
				}
			}
			if got, _ := os.ReadFile(filepath.Join(other, "bootstrap.json")); !bytes.Equal(got, unchanged) {
				t.Fatal("different origin changed")
			}
			if err := replaceManagedPairing(newPairing, path, func(dir string) error {
				if dir != path {
					t.Fatal("retry discarded checkpoint")
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
		})
	}
}
