package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Nested slots are outside the daemon's one-level pairing scan. A fresh
// command cannot inherit the previous admission, login or continuation proof.
func managedStageDir(dir string, next managedBootstrap) (string, error) {
	id := next.Manifest.Identity
	if !id.Valid() || filepath.Base(dir) != id.HubID {
		return "", errors.New("invalid managed enrollment target")
	}
	backup := dir + ".previous"
	if _, err := os.Lstat(dir); os.IsNotExist(err) && privateDir(backup) {
		// Interrupted between the two renames. No worker can own a missing slot.
		if err := os.Rename(backup, dir); err != nil {
			return "", err
		}
	}
	if _, err := os.Lstat(dir); os.IsNotExist(err) {
		return dir, nil
	}
	if !privateDir(dir) {
		return "", errors.New("managed pairing directory must be private")
	}
	body, err := readPrivate(filepath.Join(dir, "bootstrap.json"), 4096)
	if os.IsNotExist(err) {
		return dir, nil // Initial empty slot; stage validates it.
	}
	var old managedBootstrap
	if err != nil || json.Unmarshal(body, &old) != nil || !old.Manifest.Identity.Valid() {
		return "", errors.New("invalid managed pairing checkpoint")
	}
	if old == next {
		return dir, nil
	}
	previous := old.Manifest.Identity
	if previous.EnrollmentID == id.EnrollmentID {
		return "", errors.New("managed enrollment checkpoint changed")
	}
	previous.EnrollmentID = id.EnrollmentID
	if previous != id {
		return "", errors.New("Hub or Headscale origin changed; refusing to replace another pairing")
	}
	if _, err := os.Lstat(filepath.Join(dir, pairingManifestName)); !os.IsNotExist(err) {
		if m, err := readPairingManifest(dir); err != nil || m != old.Manifest {
			return "", errors.New("inconsistent managed pairing manifest")
		}
	}
	if _, err := os.Lstat(backup); !os.IsNotExist(err) {
		// A later fresh command may arrive after a crash, when the previous
		// single-use token can no longer resume the interrupted replacement.
		work := filepath.Join(filepath.Dir(dir), ".stage-"+old.Manifest.Identity.EnrollmentID)
		if !privateDir(backup) || !privateDir(work) {
			return "", errors.New("unrecognized replacement backup")
		}
		state, err := loadEnrollState(filepath.Join(dir, "enrollment.json"))
		if err != nil {
			return "", err
		}
		if state.DeviceToken == "" {
			if err := switchManagedSlot(dir, backup, filepath.Join(work, id.HubID)); err != nil {
				return "", err
			}
			return managedStageDir(dir, next)
		}
		if !deviceTokenPattern.MatchString(state.DeviceToken) {
			return "", errors.New("invalid committed pairing")
		}
		if err := os.RemoveAll(backup); err != nil {
			return "", err
		}
		if err := os.Remove(work); err != nil {
			return "", err
		}
	}
	work := filepath.Join(filepath.Dir(dir), ".stage-"+id.EnrollmentID)
	if err := os.Mkdir(work, 0700); err != nil && !os.IsExist(err) {
		return "", err
	}
	if !privateDir(work) {
		return "", errors.New("unsafe replacement directory")
	}
	return filepath.Join(work, id.HubID), nil
}

// An OS lock, rather than a persistent stop flag, releases on installer exit.
func pairingPaused(dir string) bool {
	path := dir + ".switch"
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return false
	}
	f, err := lockNode(path)
	if err != nil {
		return true
	}
	f.Close()
	return false
}

func switchManagedSlot(dir, incoming, outgoing string) error {
	pause, err := lockNode(dir + ".switch")
	if err != nil {
		return err
	}
	defer pause.Close()
	defer os.Remove(dir + ".switch")
	// The watcher cancels this one worker. Wait for all its writers to exit.
	deadline := time.Now().Add(25 * time.Second)
	for {
		unlock, err := tryPairingLock(dir)
		if err == nil {
			defer unlock()
			break
		}
		if !errors.Is(err, errNodeLocked) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !privateDir(incoming) {
		return errors.New("missing private replacement slot")
	}
	if _, err := os.Lstat(outgoing); !os.IsNotExist(err) {
		return errors.New("refusing to overwrite managed backup")
	}
	if err := os.Rename(dir, outgoing); err != nil {
		return err
	}
	if err := os.Rename(incoming, dir); err != nil {
		return errors.Join(err, os.Rename(outgoing, dir))
	}
	return nil
}

// Called only for explicit enrollment, under the installer lock. The running
// daemon must bind the new listener before redeeming the fresh command.
func withManagedReplacement(dir string, next managedBootstrap, enroll func() error) error {
	staged, err := managedStageDir(dir, next)
	if err != nil {
		return err
	}
	backup := dir + ".previous"
	work := filepath.Join(filepath.Dir(dir), ".stage-"+next.Manifest.Identity.EnrollmentID)
	if staged != dir {
		if !privateDir(staged) {
			return errors.New("missing staged managed admission")
		}
		if m, err := readPairingManifest(staged); err != nil || m != next.Manifest {
			return errors.New("wrong staged managed admission")
		}
		if err := prepareRetirement(dir, staged, next); err != nil {
			return err
		}
		if err := switchManagedSlot(dir, staged, backup); err != nil {
			return err
		}
	} else if !privateDir(backup) {
		return enroll()
	}
	if !privateDir(work) {
		return errors.New("missing replacement workspace")
	}
	if err := enroll(); err != nil {
		return errors.Join(err, switchManagedSlot(dir, backup, filepath.Join(work, filepath.Base(dir))))
	}
	if err := os.RemoveAll(backup); err != nil {
		return err
	}
	return os.Remove(work)
}

// The new device asks its own Hub to retire the old registration only after
// successful redemption. No raw device token crosses between pairing slots.
func prepareRetirement(dir, staged string, next managedBootstrap) error {
	state, err := loadEnrollState(filepath.Join(dir, "enrollment.json"))
	if err != nil {
		return err
	}
	if state.DeviceToken == "" {
		return nil
	}
	old, err := readPairingManifest(dir)
	if err != nil {
		return err
	}
	id := next.Manifest.Identity
	device := old.Identity.EnrollmentID
	key := sha256.Sum256([]byte(state.DeviceToken))
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte("engine-retire:" + id.HubID + ":" + device + ":" + id.EnrollmentID))
	body, err := json.Marshal(map[string]string{"deviceId": device, "hubInstanceId": id.HubID, "enrollmentId": id.EnrollmentID, "fingerprint": hex.EncodeToString(mac.Sum(nil))})
	if err != nil {
		return err
	}
	return writePrivate(filepath.Join(staged, "retire-previous"), body)
}

func retirePrevious(ctx context.Context, client *http.Client, dir string, state enrollState) {
	path := filepath.Join(dir, "retire-previous")
	body, err := readPrivate(path, 1024)
	if err != nil || state.DialURL == "" {
		return
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(state.DialURL, "/")+"/engine/status", bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Authorization", "Bearer "+state.DeviceToken)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return
	}
	res.Body.Close()
	if res.StatusCode == http.StatusNoContent {
		_ = os.Remove(path)
	}
}
