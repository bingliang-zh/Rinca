package main

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var upgradeID = regexp.MustCompile(`^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)
var upgradeToken = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func controlUpgradePairing() (string, pairingManifest, enrollState, error) {
	var manifest pairingManifest
	var state enrollState
	id, enrollment := os.Getenv("DEVICE_COMPAT_HUB_INSTANCE_ID"), os.Getenv("DEVICE_COMPAT_ENROLLMENT_ID")
	root := os.Getenv("DEVICE_COMPAT_PAIRINGS_DIR")
	if !upgradeID.MatchString(id) || !upgradeID.MatchString(enrollment) || !filepath.IsAbs(root) || !privateDir(root) {
		return "", manifest, state, errors.New("invalid local control upgrade identity")
	}
	dir := filepath.Join(root, id)
	manifest, err := readPairingManifest(dir)
	if err != nil || manifest.Identity.HubID != id || manifest.Identity.EnrollmentID != enrollment ||
		manifest.Identity.BootstrapURL != os.Getenv("DEVICE_COMPAT_HUB_URL") {
		return "", manifest, state, errors.New("the command does not match an existing pairing on this device")
	}
	if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); !os.IsNotExist(err) {
		return "", manifest, state, errors.New("the pairing was revoked")
	}
	body, err := readPrivate(filepath.Join(dir, "enrollment.json"), 4096)
	if err != nil || json.Unmarshal(body, &state) != nil || !upgradeToken.MatchString(state.RegistrationToken) {
		return "", manifest, state, errors.New("the pairing has no valid enrollment receipt")
	}
	return dir, manifest, state, nil
}

func stageControlUpgrade(dir string, manifest pairingManifest) error {
	file := filepath.Join(dir, "control-token")
	if saved, err := readPrivate(file, 512); os.IsNotExist(err) && !manifest.Control {
		var key [32]byte
		if _, err := rand.Read(key[:]); err != nil {
			return err
		}
		if err := writePrivate(file, []byte(base64.RawURLEncoding.EncodeToString(key[:])+"\n")); err != nil {
			return err
		}
	} else if err != nil || !upgradeToken.MatchString(strings.TrimSpace(string(saved))) {
		return errors.New("the saved control credential is unavailable or damaged")
	}
	manifest.Control = true
	body, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	return writePrivate(filepath.Join(dir, pairingManifestName), body)
}

func runControlUpgradeCLI(action string) {
	dir, manifest, state, err := controlUpgradePairing()
	if err != nil {
		log.Fatal(err)
	}
	if action == "control-check" {
		return
	}
	if action == "control-stage" {
		if err := stageControlUpgrade(dir, manifest); err != nil {
			log.Fatal(err)
		}
		return
	}
	grant := os.Getenv("DEVICE_COMPAT_CONTROL_GRANT")
	credential := readFirstLine(filepath.Join(dir, "control-token"))
	if !manifest.Control || !upgradeToken.MatchString(grant) || !upgradeToken.MatchString(credential) {
		log.Fatal("control upgrade is not staged or its authorization is invalid")
	}
	body, err := json.Marshal(map[string]string{
		"hubInstanceId": manifest.Identity.HubID, "enrollmentId": manifest.Identity.EnrollmentID,
		"grant": grant, "controlToken": credential,
	})
	if err != nil {
		log.Fatal(err)
	}
	client := &http.Client{Timeout: 9 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	deadline := time.Now().Add(75 * time.Second)
	for {
		req, err := http.NewRequest(http.MethodPost, manifest.Identity.BootstrapURL+"/device-compat/control", bytes.NewReader(body))
		if err != nil {
			log.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+state.RegistrationToken)
		req.Header.Set("Content-Type", "application/json")
		response, err := client.Do(req)
		if err == nil {
			response.Body.Close()
			switch response.StatusCode {
			case http.StatusNoContent:
				fmt.Println("Mode control enabled on the original pairing.")
				return
			case http.StatusBadGateway: // The freshly restarted listener may not be ready.
			default:
				log.Fatalf("Hub rejected the control upgrade (HTTP %d)", response.StatusCode)
			}
		}
		if time.Now().After(deadline) {
			log.Fatal("Hub has not verified the staged control upgrade; retry the same command")
		}
		time.Sleep(time.Second)
	}
}
