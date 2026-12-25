package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"time"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
)

const pairingReplacementName = "replacement-pending"

func pairingReplacing(dir string) bool {
	_, err := os.Lstat(filepath.Join(dir, pairingReplacementName))
	return !os.IsNotExist(err)
}

// A command's origin comes from the authenticated installer. The pairing ID
// alone is not authorization to replace a differently named Hub.
func replaceManagedPairing(next managedBootstrap, dest string, stage func(string) error) error {
	id := next.Manifest.Identity
	root := filepath.Dir(dest)
	if !id.Valid() || filepath.Base(dest) != id.HubID || !privateDir(root) {
		return errors.New("invalid managed replacement target")
	}
	unlockRegistry, err := tryPairingLock(root)
	if err != nil {
		return err
	}
	defer unlockRegistry()
	entries, err := os.ReadDir(root)
	if err != nil {
		return err
	}
	var obsolete []string
	resume := false
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		old, err := replacementIdentity(dir)
		if err != nil {
			continue
		}
		if old.BootstrapURL != id.BootstrapURL {
			if dir == dest {
				return errors.New("this Hub instance is already paired to a different HTTPS origin")
			}
			continue
		}
		if dir == dest && old.EnrollmentID == id.EnrollmentID {
			resume = true
			continue
		}
		obsolete = append(obsolete, dir)
	}
	work := filepath.Join(root, ".replacement-"+id.EnrollmentID)
	if _, err := os.Lstat(work); len(obsolete) == 0 && os.IsNotExist(err) {
		return stage(dest)
	}

	// Hidden staging paths are not watched by the runtime. Reserve a fresh
	// admission without stopping or reusing the old Tailnet node.
	if err := os.Mkdir(work, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	if !privateDir(work) {
		return errors.New("replacement checkpoint must be private")
	}
	staged := filepath.Join(work, id.HubID)
	if resume {
		staged = dest
	}
	complete := false
	defer func() {
		if complete {
			_ = os.RemoveAll(work)
		}
	}()
	if !resume {
		if _, err := os.Lstat(dest); !os.IsNotExist(err) && !slices.Contains(obsolete, dest) {
			return errors.New("will not overwrite unrecognized pairing state")
		}
	}
	if err := stage(staged); err != nil {
		return err
	}

	// Pause only the matched workers. Wait for their locks before moving
	// files: a winding-down worker must never write into the replacement.
	for _, dir := range obsolete {
		marker := filepath.Join(dir, pairingReplacementName)
		if err := writePrivate(marker, []byte("pending\n")); err != nil {
			return err
		}
		defer os.Remove(marker)
		unlock, err := waitPairingUnlock(dir)
		if err != nil {
			return err
		}
		defer unlock()
	}
	archive, err := os.MkdirTemp(work, "previous-")
	if err != nil {
		return err
	}
	moved := 0
	archived := func(i int) string { return filepath.Join(archive, filepath.Base(obsolete[i])) }
	restore := func() {
		for i := moved - 1; i >= 0; i-- {
			_ = os.Rename(archived(i), obsolete[i])
		}
	}
	for i, dir := range obsolete {
		if err := os.Rename(dir, archived(i)); err != nil {
			restore()
			return err
		}
		moved++
	}
	if !resume {
		if err := os.Rename(staged, dest); err != nil {
			restore()
			return err
		}
	}
	complete = true
	return nil
}

func replacementIdentity(dir string) (enginetailnet.Identity, error) {
	if !privateDir(dir) {
		return enginetailnet.Identity{}, errors.New("pairing directory is not private")
	}
	manifest, err := readPairingManifest(dir)
	if err == nil {
		return manifest.Identity, nil
	}
	// An interrupted stage can leave a checkpoint before publishing a manifest.
	if _, manifestErr := os.Lstat(filepath.Join(dir, pairingManifestName)); !os.IsNotExist(manifestErr) {
		return enginetailnet.Identity{}, err
	}
	body, err := readPrivate(filepath.Join(dir, "bootstrap.json"), 4096)
	var pending managedBootstrap
	if err != nil || json.Unmarshal(body, &pending) != nil || !pending.Manifest.Identity.Valid() || pending.Manifest.Identity.HubID != filepath.Base(dir) {
		return enginetailnet.Identity{}, errors.New("invalid pairing checkpoint")
	}
	return pending.Manifest.Identity, nil
}

func waitPairingUnlock(dir string) (func(), error) {
	for deadline := time.Now().Add(15 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		unlock, err := tryPairingLock(dir)
		if !errors.Is(err, errNodeLocked) {
			return unlock, err
		}
		if time.Now().After(deadline) {
			return nil, errors.New("old pairing did not stop; retry the enrollment command")
		}
	}
}
