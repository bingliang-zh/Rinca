package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
)

func TestExplicitManagedReplacement(t *testing.T) {
	id := enginetailnet.Identity{HubID: "11111111-1111-4111-8111-111111111111", EnrollmentID: "22222222-2222-4222-8222-222222222222", BootstrapURL: "https://hub.test", HeadscaleURL: "https://hs.test"}
	dir := filepath.Join(t.TempDir(), id.HubID)
	old := managedBootstrap{Manifest: pairingManifest{Identity: id}, DeviceName: "device"}
	next := old
	next.Manifest.Identity.EnrollmentID = "33333333-3333-4333-8333-333333333333"
	seed := func(path string, b managedBootstrap) {
		t.Helper()
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		for name, value := range map[string]any{"bootstrap.json": b, pairingManifestName: b.Manifest} {
			data, _ := json.Marshal(value)
			if err := writePrivate(filepath.Join(path, name), data); err != nil {
				t.Fatal(err)
			}
		}
	}
	seed(dir, old)
	data, _ := json.Marshal(enrollState{DeviceToken: strings.Repeat("b", 43), DialURL: "http://100.64.0.1"})
	if err := writePrivate(filepath.Join(dir, "enrollment.json"), data); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"origin", "control"} {
		other := next
		if field == "origin" {
			other.Manifest.Identity.BootstrapURL = "https://other.test"
		} else {
			other.Manifest.Identity.HeadscaleURL = "https://other.test"
		}
		if _, err := managedStageDir(dir, other); err == nil {
			t.Fatal("accepted changed " + field)
		}
	}
	staged, err := managedStageDir(dir, next)
	if err != nil || staged == dir {
		t.Fatalf("expected separate admission: %s %v", staged, err)
	}
	seed(staged, next)
	check := func(want managedBootstrap) {
		t.Helper()
		if m, err := readPairingManifest(dir); err != nil || m != want.Manifest {
			t.Fatalf("unexpected active slot: %v %v", m, err)
		}
	}
	// Killing the installer in the two-rename window must not lose either slot.
	if err := os.Rename(dir, dir+".previous"); err != nil {
		t.Fatal(err)
	}
	if resume, err := managedStageDir(dir, next); err != nil || resume != staged {
		t.Fatal("interrupted swap lost staged identity")
	}
	check(old)
	unlock, err := tryPairingLock(dir)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		defer unlock()
		for until := time.Now().Add(2 * time.Second); time.Now().Before(until); time.Sleep(time.Millisecond) {
			if pairingPaused(dir) {
				return
			}
		}
	}()
	failed := errors.New("join failed")
	if err := withManagedReplacement(dir, next, func() error { check(next); return failed }); !errors.Is(err, failed) {
		t.Fatal(err)
	}
	check(old)
	if _, err := os.Stat(filepath.Join(dir, "enrollment.json")); err != nil {
		t.Fatal("lost original credential")
	}
	if again, err := managedStageDir(dir, next); err != nil || again != staged {
		t.Fatal("rollback lost retry checkpoint")
	}
	// An interruption after the swap but before redeem must still roll back.
	if err := switchManagedSlot(dir, staged, dir+".previous"); err != nil {
		t.Fatal(err)
	}
	if err := withManagedReplacement(dir, next, func() error { return failed }); !errors.Is(err, failed) {
		t.Fatal(err)
	}
	check(old)
	// An expired, interrupted command must not block a different fresh one.
	if err := switchManagedSlot(dir, staged, dir+".previous"); err != nil {
		t.Fatal(err)
	}
	fresh := next
	fresh.Manifest.Identity.EnrollmentID = "44444444-4444-4444-8444-444444444444"
	if path, err := managedStageDir(dir, fresh); err != nil || path == dir || path == staged {
		t.Fatal("fresh recovery did not isolate admission", err)
	}
	check(old)
	if err := withManagedReplacement(dir, next, func() error { check(next); return nil }); err != nil {
		t.Fatal(err)
	}
	check(next)
	if again, err := managedStageDir(dir, next); err != nil || again != dir {
		t.Fatal("same command replaced itself")
	}
	if _, err := os.Stat(filepath.Join(dir, "enrollment.json")); !os.IsNotExist(err) {
		t.Fatal("inherited previous credential")
	}
	if _, err := os.Stat(filepath.Join(dir, "retire-previous")); err != nil {
		t.Fatal(err)
	}
}
