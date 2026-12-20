package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/compattailnet"
	"golang.org/x/sys/unix"
)

type managedBootstrap struct {
	Manifest    pairingManifest `json:"manifest"`
	Fingerprint [32]byte        `json:"fingerprint"`
	DeviceName  string          `json:"deviceName"`
	Host        string          `json:"host"`
}

func managedBootstrapFromEnv() (managedBootstrap, string, string, error) {
	identity := compattailnet.Identity{
		HubID: os.Getenv("DEVICE_COMPAT_HUB_INSTANCE_ID"), EnrollmentID: os.Getenv("DEVICE_COMPAT_ENROLLMENT_ID"),
		BootstrapURL: os.Getenv("DEVICE_COMPAT_HUB_URL"), HeadscaleURL: os.Getenv("DEVICE_COMPAT_HEADSCALE_LOGIN_URL"),
	}
	root := os.Getenv("DEVICE_COMPAT_PAIRINGS_DIR")
	token := os.Getenv("DEVICE_COMPAT_ENROLL_TOKEN")
	host, name := os.Getenv("DEVICE_COMPAT_HOST"), strings.TrimSpace(os.Getenv("DEVICE_COMPAT_DEVICE_NAME"))
	if !identity.Valid() || len(token) != 43 || !credentialPattern.MatchString(token) || !filepath.IsAbs(root) || !privateDir(root) ||
		(host != "rebecca" && host != "spark") || name == "" || strings.ContainsAny(name, "\r\n") {
		return managedBootstrap{}, "", "", errors.New("invalid managed onboarding context")
	}
	return managedBootstrap{
		Manifest:    pairingManifest{Identity: identity, Control: os.Getenv("DEVICE_COMPAT_CONTROL_AVAILABLE") == "1"},
		Fingerprint: sha256.Sum256([]byte(token)), DeviceName: name, Host: host,
	}, filepath.Join(root, identity.HubID), token, nil
}

func stageManagedPairing(bootstrap managedBootstrap, dir, token string) error {
	if err := forgetRetiredPairing(dir, bootstrap.Manifest.Identity); err != nil {
		return err
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	if !privateDir(dir) {
		return errors.New("managed pairing directory must be private")
	}
	checkpointPath := filepath.Join(dir, "bootstrap.json")
	if contents, err := readPrivate(checkpointPath, 4096); err == nil {
		var previous managedBootstrap
		if json.Unmarshal(contents, &previous) != nil || previous != bootstrap {
			return errors.New("an existing pairing belongs to a different onboarding command")
		}
	} else if os.IsNotExist(err) {
		state, err := os.ReadDir(dir)
		if err != nil || len(state) != 0 {
			return errors.New("unrecognized existing pairing state")
		}
		contents, err := json.Marshal(bootstrap)
		if err != nil {
			return err
		}
		if err := writePrivate(checkpointPath, contents); err != nil {
			return err
		}
	} else {
		return err
	}
	if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); !os.IsNotExist(err) {
		return errors.New("the existing enrollment was revoked")
	}
	tokens := []string{"data-token", "monitor-token", "continuation-token"}
	if bootstrap.Manifest.Control {
		tokens = append(tokens, "control-token")
	}
	for _, name := range tokens {
		file := filepath.Join(dir, name)
		contents, err := readPrivate(file, 512)
		if err == nil {
			if !credentialPattern.MatchString(strings.TrimSpace(string(contents))) {
				return errors.New("invalid saved pairing credential")
			}
			continue
		}
		if !os.IsNotExist(err) {
			return err
		}
		var random [32]byte
		if _, err := rand.Read(random[:]); err != nil {
			return err
		}
		if err := writePrivate(file, []byte(base64.RawURLEncoding.EncodeToString(random[:])+"\n")); err != nil {
			return err
		}
	}
	manifestPath := filepath.Join(dir, pairingManifestName)
	if existing, err := readPrivate(manifestPath, 4096); err == nil {
		var previous pairingManifest
		if json.Unmarshal(existing, &previous) != nil || previous != bootstrap.Manifest {
			return errors.New("managed pairing manifest mismatch")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	proof := readFirstLine(filepath.Join(dir, "continuation-token"))
	deadline := time.Now().Add(50 * time.Second)
	for {
		unlock, err := tryPairingLock(dir)
		if err == nil {
			defer unlock()
			return stageManagedNode(dir, manifestPath, bootstrap.Manifest, token, proof)
		}
		if !errors.Is(err, unix.EWOULDBLOCK) {
			return err
		}
		// Another process owns the local node. It is never safe to retire
		// its admission. Revalidate a published ready address without repair.
		ready, err := readPrivate(filepath.Join(dir, pairingAddressName), 64)
		if err == nil {
			grant, err := requestManagedAdmission(bootstrap.Manifest.Identity, token, proof, true)
			if err != nil {
				return err
			}
			for _, address := range grant.Addresses {
				if address == strings.TrimSpace(string(ready)) {
					return nil
				}
			}
			return errors.New("running node does not match the Hub admission")
		}
		if !os.IsNotExist(err) || time.Now().After(deadline) {
			return errors.New("could not reconcile the running node; retry the original command")
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func forgetRetiredPairing(dir string, replacement compattailnet.Identity) error {
	if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); os.IsNotExist(err) {
		return nil
	}
	previous, err := readPairingManifest(dir)
	if err != nil || previous.Identity.HubID != replacement.HubID || previous.Identity.EnrollmentID == replacement.EnrollmentID {
		return errors.New("the existing enrollment has been revoked; use a new Admin command")
	}
	unlock, err := tryPairingLock(dir)
	if err != nil {
		return errors.New("the old pairing is still shutting down")
	}
	defer unlock()
	if _, err := readPrivate(filepath.Join(dir, pairingRetiredName), 32); err != nil {
		return errors.New("the old pairing is still being retired")
	}
	obsolete := filepath.Join(filepath.Dir(dir), ".retired-"+previous.Identity.EnrollmentID)
	if err := os.Rename(dir, obsolete); err != nil {
		return err
	}
	return os.RemoveAll(obsolete)
}

func stageManagedNode(dir, manifestPath string, manifest pairingManifest, token, proof string) error {
	if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); !os.IsNotExist(err) {
		return errors.New("the existing enrollment was revoked")
	}
	saved, err := compattailnet.HasPersistentLogin(filepath.Join(dir, "tailscale"), manifest.Identity)
	if err != nil {
		return err
	}
	if _, err := readPrivate(filepath.Join(dir, pairingJoinedName), 64); !os.IsNotExist(err) && (err != nil || !saved) {
		return errors.New("the known Tailnet login is missing or damaged")
	}
	grant, err := requestManagedAdmission(manifest.Identity, token, proof, saved)
	if err != nil {
		return err
	}
	keyFile := filepath.Join(dir, "join-key")
	if saved {
		if err := os.Remove(keyFile); err != nil && !os.IsNotExist(err) {
			return err
		}
	} else {
		if err := compattailnet.ResetPartialLogin(filepath.Join(dir, "tailscale"), manifest.Identity); err != nil {
			return err
		}
		if err := writePrivate(keyFile, []byte(grant.Key+"\n")); err != nil {
			return err
		}
	}
	body, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	return writePrivate(manifestPath, body)
}

type managedGrant struct {
	State     string   `json:"state"`
	Key       string   `json:"key"`
	Addresses []string `json:"addresses"`
}

func requestManagedAdmission(identity compattailnet.Identity, installToken, proof string, saved bool) (managedGrant, error) {
	var grant managedGrant
	client := &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	localNode := "unregistered"
	if saved {
		localNode = "persisted"
	}
	payload, err := json.Marshal(map[string]string{"localNode": localNode, "hubInstanceId": identity.HubID})
	if err != nil {
		return grant, err
	}
	req, err := http.NewRequest(http.MethodPost, identity.BootstrapURL+"/device-compat/tailnet-key", bytes.NewReader(payload))
	if err != nil {
		return grant, err
	}
	req.Header.Set("Authorization", "Bearer "+installToken)
	req.Header.Set("X-Compat-Continuation", proof)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return grant, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return grant, fmt.Errorf("Hub did not verify managed admission (HTTP %d)", res.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&grant) != nil || (saved && (grant.State != "joined" || len(grant.Addresses) == 0)) ||
		(!saved && (grant.State != "join" || !credentialPattern.MatchString(grant.Key))) {
		return managedGrant{}, errors.New("invalid managed Tailnet admission")
	}
	return grant, nil
}

func waitManagedAddress(ctx context.Context, dir string) (netip.Addr, error) {
	prefix := netip.MustParsePrefix("100.64.0.0/10")
	tick := time.NewTicker(250 * time.Millisecond)
	defer tick.Stop()
	for {
		if _, err := os.Lstat(filepath.Join(dir, pairingRevokedName)); !os.IsNotExist(err) {
			return netip.Addr{}, errors.New("managed pairing was revoked")
		}
		body, err := readPrivate(filepath.Join(dir, pairingAddressName), 64)
		if err == nil {
			ip, err := netip.ParseAddr(strings.TrimSpace(string(body)))
			if err != nil || !prefix.Contains(ip) {
				return netip.Addr{}, errors.New("invalid managed pairing address")
			}
			return ip, nil
		}
		if !os.IsNotExist(err) {
			return netip.Addr{}, err
		}
		select {
		case <-ctx.Done():
			return netip.Addr{}, errors.New("managed Tailnet listener did not become ready; retry the original command")
		case <-tick.C:
		}
	}
}

func runManagedInstallCLI(stage bool) {
	bootstrap, dir, token, err := managedBootstrapFromEnv()
	if err != nil {
		log.Fatal(err)
	}
	if stage {
		if err := stageManagedPairing(bootstrap, dir, token); err != nil {
			log.Fatal(err)
		}
		return
	}
	contents, err := readPrivate(filepath.Join(dir, "bootstrap.json"), 4096)
	var previous managedBootstrap
	if err != nil || json.Unmarshal(contents, &previous) != nil || previous != bootstrap {
		log.Fatal("managed onboarding checkpoint does not match this command")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 70*time.Second)
	defer cancel()
	ip, err := waitManagedAddress(ctx, dir)
	if err != nil {
		log.Fatal(err)
	}
	identity := bootstrap.Manifest.Identity
	target := enrollTarget{
		HubURL: identity.BootstrapURL, StateFile: filepath.Join(dir, "enrollment.json"), Token: token,
		Hostname: bootstrap.DeviceName, Platform: "Linux", Profile: bootstrap.Host, HubInstanceID: identity.HubID,
		// The managed shell flow exports this when neither the control probe
		// nor engine discovery found anything to serve.
		MonitorOnly:       os.Getenv("DEVICE_COMPAT_MONITOR_ONLY") == "1",
		ContinuationProof: readFirstLine(filepath.Join(dir, "continuation-token")),
		Hardware:          &enrollHardware{MonitorToken: readFirstLine(filepath.Join(dir, "monitor-token"))},
	}
	target.DataPlane.BaseURL = "http://" + netip.AddrPortFrom(ip, 8192).String()
	target.DataPlane.Token = readFirstLine(filepath.Join(dir, "data-token"))
	if bootstrap.Manifest.Control {
		target.Hardware.ControlToken = readFirstLine(filepath.Join(dir, "control-token"))
	}
	if verified, err := VerifyEnrollment(target); err == nil && verified {
		fmt.Println("Compat pairing already verified")
		return
	}
	if _, err := Enroll(target); err != nil {
		log.Fatal(err)
	}
	fmt.Println("Compat pairing verified by the Hub")
}
