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

// A new command is not authority to replace the existing Tailnet node. Only
// a completed pairing pinned to both original origins can be confirmed.
func confirmablePairing(dir string, old, next managedBootstrap) error {
	manifest, err := readPairingManifest(dir)
	id := old.Manifest.Identity
	if err != nil || manifest != old.Manifest || id.EnrollmentID == next.Manifest.Identity.EnrollmentID {
		return errors.New("cannot confirm this checkpoint; resume the original enrollment command")
	}
	id.EnrollmentID = next.Manifest.Identity.EnrollmentID
	if id != next.Manifest.Identity {
		return errors.New("Hub or Headscale origin changed; refusing to replace the existing pairing")
	}
	state, err := loadEnrollState(filepath.Join(dir, "enrollment.json"))
	if err != nil || !deviceTokenPattern.MatchString(state.DeviceToken) || state.DialURL == "" {
		return errors.New("incomplete managed pairing; resume the original enrollment command")
	}
	return nil
}

type confirmation struct {
	DeviceID     string `json:"deviceId"`
	HubID        string `json:"hubInstanceId"`
	EnrollmentID string `json:"enrollmentId"`
	Fingerprint  string `json:"fingerprint"`
	Deadline     int64  `json:"deadline"`
}

// The installer does not own the live userspace Tailnet. Hand the request to
// its status watcher using the pairing's private, atomic file channel.
func confirmManaged(ctx context.Context, dir string, old, next managedBootstrap, token string) error {
	if err := confirmablePairing(dir, old, next); err != nil {
		return err
	}
	id := next.Manifest.Identity
	request := filepath.Join(dir, "confirm-request")
	reply := filepath.Join(dir, "confirm-"+id.EnrollmentID)
	if err := os.Remove(reply); err != nil && !os.IsNotExist(err) {
		return err
	}
	deadline, _ := ctx.Deadline()
	// Never put a usable enrollment token or its database hash on disk.
	device := old.Manifest.Identity.EnrollmentID
	key := sha256.Sum256([]byte(token))
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte("engine-confirm:" + id.HubID + ":" + device + ":" + id.EnrollmentID))
	body, err := json.Marshal(confirmation{
		DeviceID: device, HubID: id.HubID, EnrollmentID: id.EnrollmentID,
		Fingerprint: hex.EncodeToString(mac.Sum(nil)), Deadline: deadline.Unix(),
	})
	if err != nil {
		return err
	}
	if err := writePrivate(request, body); err != nil {
		return err
	}
	defer os.Remove(request)
	defer os.Remove(reply)
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return errors.New("timed out confirming existing pairing; check Engine connectivity and retry with a fresh command")
		case <-tick.C:
			if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); !os.IsNotExist(err) {
				return errors.New("managed pairing was revoked")
			}
			if result, err := readPrivate(reply, 32); err == nil {
				if string(result) == "ok" {
					return nil
				}
				return errors.New("Hub did not confirm the existing pairing; check registration and use a fresh Admin command")
			} else if !os.IsNotExist(err) {
				return err
			}
		}
	}
}

func processConfirmation(ctx context.Context, client *http.Client, dir string, state enrollState) {
	path := filepath.Join(dir, "confirm-request")
	body, err := readPrivate(path, 1024)
	if err != nil {
		return
	}
	var c confirmation
	manifest, err := readPairingManifest(dir)
	if err != nil || json.Unmarshal(body, &c) != nil || c.Deadline <= time.Now().Unix() ||
		manifest.Identity.HubID != c.HubID || manifest.Identity.EnrollmentID != c.DeviceID || state.DialURL == "" {
		_ = os.Remove(path)
		return
	}
	id := manifest.Identity
	id.EnrollmentID = c.EnrollmentID
	if !id.Valid() || id.EnrollmentID == c.DeviceID {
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
	if res.StatusCode >= 500 {
		return
	}
	result := "rejected"
	if res.StatusCode == http.StatusNoContent {
		result = "ok"
	}
	_ = writePrivate(filepath.Join(dir, "confirm-"+c.EnrollmentID), []byte(result))
}
