// Direct Hub enrollment for the device data plane.
//
// The operator flow is one line on the device:
//
//	DEVICE_COMPAT_HOST=rebecca \
//	DEVICE_COMPAT_HUB_URL=https://ai.matrix.local.com \
//	DEVICE_COMPAT_ENROLL_TOKEN=<admin-generated token> \
//	DEVICE_COMPAT_PUBLIC_URL=http://<device>:8192 \
//	device-compat enroll
//
// POST /device-compat/enroll consumes the one-time token and returns a scoped
// registration credential, independent of the data-plane token.
package main

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/devicecompat"
)

func readFirstLine(path string) string {
	contents, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(contents), "\n") {
		if trimmed := strings.TrimSpace(line); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

type enrollTarget struct {
	HubURL    string `json:"-"`
	StateFile string `json:"-"`
	Token     string `json:"token"`
	Hostname  string `json:"hostname"`
	Platform  string `json:"platform"`
	Profile   string `json:"profile"`
	// MonitorOnly marks a device with no detectable engine: the Hub skips its
	// model and metric readiness probes and enrolls telemetry only.
	MonitorOnly bool `json:"monitorOnly,omitempty"`
	DataPlane   struct {
		BaseURL string `json:"baseUrl"`
		Token   string `json:"token"`
	} `json:"dataPlane"`
	Hardware            *enrollHardware `json:"hardware,omitempty"`
	RegistrationReceipt string          `json:"registrationReceipt,omitempty"`
	HubInstanceID       string          `json:"hubInstanceId,omitempty"`
	ContinuationProof   string          `json:"-"`
}

type enrollHardware struct {
	MonitorToken string `json:"monitorToken"`
	ControlToken string `json:"controlToken,omitempty"`
}

type enrollState struct {
	RegistrationToken string `json:"registration_token"`
}

type enrollmentCheckpoint struct {
	Fingerprint [32]byte
	Receipt     string
	HubURL      string
}

func loadEnrollState(path string) (enrollState, error) {
	var state enrollState
	contents, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return state, nil
		}
		return state, err
	}
	if err := json.Unmarshal(contents, &state); err != nil {
		return enrollState{}, nil // A corrupted file re-enrolls.
	}
	return state, nil
}

// Enroll consumes the one-time token and persists the registration credential.
func Enroll(target enrollTarget) (string, error) {
	if _, err := devicecompat.ResolveHost(devicecompat.HostID(target.Profile)); err != nil {
		return "", fmt.Errorf("set DEVICE_COMPAT_HOST to a supported local profile: %w", err)
	}
	var pendingPath string
	resumed := false
	if target.Hardware != nil {
		var err error
		target.RegistrationReceipt, pendingPath, resumed, err = prepareManagedReceipt(target)
		if err != nil {
			return "", err
		}
	}
	payload, err := json.Marshal(target)
	if err != nil {
		return "", err
	}
	// Prove the destination is writable before consuming the one-time token.
	temporary, err := os.CreateTemp(filepath.Dir(target.StateFile), ".compat-registration-*")
	if err != nil {
		return "", err
	}
	defer os.Remove(temporary.Name())
	defer temporary.Close()
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	var accepted enrollState
	for attempt := 0; ; attempt++ {
		if resumed && registrationValid(target.HubURL, target.RegistrationReceipt) {
			accepted.RegistrationToken = target.RegistrationReceipt
			break
		}
		resumed = false
		accepted, err = exchangeEnrollment(client, target.HubURL, target.ContinuationProof, payload)
		if err == nil {
			break
		}
		if target.RegistrationReceipt != "" && !errors.Is(err, errReadiness) && registrationValid(target.HubURL, target.RegistrationReceipt) {
			// The transaction succeeded but the reply was lost. The scoped
			// receipt proves the result without reusing the installation token.
			accepted.RegistrationToken = target.RegistrationReceipt
			break
		}
		if target.RegistrationReceipt == "" || attempt >= 11 || !errors.Is(err, errReadiness) {
			return "", err
		}
		// A structured readiness failure is sent only before the token is
		// consumed. Retry while this installation still owns its Tailnet node.
		time.Sleep(time.Second)
	}
	if err := finalizeEnrollment(temporary, target.StateFile, accepted); err != nil {
		return "", err
	}
	if pendingPath != "" {
		_ = os.Remove(pendingPath)
	}
	return accepted.RegistrationToken, nil
}

func finalizeEnrollment(temp *os.File, path string, state enrollState) error {
	if err := json.NewEncoder(temp).Encode(state); err != nil {
		return err
	}
	if err := temp.Sync(); err != nil {
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	return os.Rename(temp.Name(), path)
}

func recoverAcceptedEnrollment(target enrollTarget) bool {
	pending := target.StateFile + ".pending"
	contents, err := os.ReadFile(pending)
	if err != nil {
		return false
	}
	var checkpoint enrollmentCheckpoint
	if json.Unmarshal(contents, &checkpoint) != nil || checkpoint.HubURL != target.HubURL {
		return false
	}
	decoded, err := base64.RawURLEncoding.DecodeString(checkpoint.Receipt)
	if err != nil || len(decoded) != 32 || !registrationValid(target.HubURL, checkpoint.Receipt) {
		return false
	}
	temporary, err := os.CreateTemp(filepath.Dir(target.StateFile), ".compat-recovery-*")
	if err != nil {
		return false
	}
	defer os.Remove(temporary.Name())
	defer temporary.Close()
	if finalizeEnrollment(temporary, target.StateFile, enrollState{RegistrationToken: checkpoint.Receipt}) != nil {
		return false
	}
	_ = os.Remove(pending)
	return true
}

// Persist the device-generated receipt before the request. A second process
// may resume only the exact request; the install token itself is not saved.
func prepareManagedReceipt(target enrollTarget) (receipt, path string, resumed bool, err error) {
	path = target.StateFile + ".pending"
	payload, err := json.Marshal(target)
	if err != nil {
		return "", path, false, err
	}
	fingerprint := sha256.Sum256(append([]byte(target.HubURL+"\x00"), payload...))
	readCheckpoint := func() (string, error) {
		contents, err := os.ReadFile(path)
		if err != nil {
			return "", err
		}
		var existing enrollmentCheckpoint
		if err := json.Unmarshal(contents, &existing); err != nil || existing.Fingerprint != fingerprint || existing.HubURL != target.HubURL {
			return "", errors.New("existing onboarding checkpoint does not match this installation")
		}
		secret, err := base64.RawURLEncoding.DecodeString(existing.Receipt)
		if err != nil || len(secret) != 32 {
			return "", errors.New("invalid onboarding checkpoint")
		}
		return existing.Receipt, nil
	}
	if receipt, err := readCheckpoint(); !os.IsNotExist(err) {
		return receipt, path, true, err
	}
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		return "", path, false, err
	}
	receipt = base64.RawURLEncoding.EncodeToString(key[:])
	tmp, err := os.CreateTemp(filepath.Dir(path), ".compat-checkpoint-*")
	if err != nil {
		return "", path, false, err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if err := json.NewEncoder(tmp).Encode(enrollmentCheckpoint{Fingerprint: fingerprint, Receipt: receipt, HubURL: target.HubURL}); err != nil {
		return "", path, false, err
	}
	if err := tmp.Sync(); err != nil {
		return "", path, false, err
	}
	if err := tmp.Close(); err != nil {
		return "", path, false, err
	}
	if err := os.Link(tmp.Name(), path); err != nil {
		if os.IsExist(err) {
			receipt, err := readCheckpoint()
			return receipt, path, true, err
		}
		return "", path, false, err
	}
	return receipt, path, false, nil
}

var errReadiness = errors.New("Hub could not verify device readiness")

func exchangeEnrollment(client *http.Client, hubURL, continuation string, payload []byte) (enrollState, error) {
	var state enrollState
	request, err := http.NewRequest(http.MethodPost, hubURL+"/device-compat/enroll", bytes.NewReader(payload))
	if err != nil {
		return state, err
	}
	request.Header.Set("Content-Type", "application/json")
	if continuation != "" {
		request.Header.Set("X-Compat-Continuation", continuation)
	}
	response, err := client.Do(request)
	if err != nil {
		return state, err
	}
	defer response.Body.Close()
	body := io.LimitReader(response.Body, 16*1024)
	if response.StatusCode != http.StatusOK {
		if response.StatusCode == http.StatusBadGateway {
			var failure struct {
				Error string `json:"error"`
			}
			if json.NewDecoder(body).Decode(&failure) == nil && failure.Error == "device_readiness_failed" {
				return state, errReadiness
			}
		}
		return state, fmt.Errorf("enroll returned %d", response.StatusCode)
	}
	if err := json.NewDecoder(body).Decode(&state); err != nil {
		return state, err
	}
	if state.RegistrationToken == "" {
		return state, fmt.Errorf("enroll returned no registration credential")
	}
	return state, nil
}

// registrationValid checks the Hub registration, not Fleet device access.
func registrationValid(hubURL, token string) bool {
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	request, err := http.NewRequest(http.MethodGet, hubURL+"/device-compat/status", nil)
	if err != nil {
		return false
	}
	request.Header.Set("Authorization", "Bearer "+token)
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	defer response.Body.Close()
	return response.StatusCode == http.StatusNoContent
}

// runEnrollCLI is the `device-compat enroll` subcommand: read the env, enroll
// once, print the outcome. It is the whole operator flow.
func runEnrollCLI() {
	hostname, err := os.Hostname()
	if err != nil {
		log.Fatalf("device-compat enroll: %v", err)
	}
	hostname, _, _ = strings.Cut(hostname, ".")
	target := enrollTarget{
		HubURL: strings.TrimRight(os.Getenv("DEVICE_COMPAT_HUB_URL"), "/"),
		StateFile: env("DEVICE_COMPAT_ENROLL_STATE_FILE",
			"/home/bl/Services/device-compat/enrollment.json"),
		Token:    os.Getenv("DEVICE_COMPAT_ENROLL_TOKEN"),
		Hostname: env("DEVICE_COMPAT_DEVICE_NAME", hostname),
		Platform: "Linux",
		Profile:  strings.TrimSpace(os.Getenv("DEVICE_COMPAT_HOST")),
	}
	target.DataPlane.BaseURL = strings.TrimRight(os.Getenv("DEVICE_COMPAT_PUBLIC_URL"), "/")
	target.DataPlane.Token = readFirstLine(os.Getenv("DEVICE_COMPAT_TOKEN_FILE"))
	missing := []string{}
	if monitorFile := os.Getenv("DEVICE_COMPAT_MONITOR_TOKEN_FILE"); monitorFile != "" {
		target.Hardware = &enrollHardware{MonitorToken: readFirstLine(monitorFile)}
		if target.Hardware.MonitorToken == "" {
			missing = append(missing, "a token in DEVICE_COMPAT_MONITOR_TOKEN_FILE")
		}
		if controlFile := os.Getenv("DEVICE_COMPAT_CONTROL_TOKEN_FILE"); controlFile != "" {
			target.Hardware.ControlToken = readFirstLine(controlFile)
			if target.Hardware.ControlToken == "" {
				missing = append(missing, "a token in DEVICE_COMPAT_CONTROL_TOKEN_FILE")
			}
		}
	}
	if target.HubURL == "" {
		missing = append(missing, "DEVICE_COMPAT_HUB_URL")
	}
	if target.Token == "" {
		missing = append(missing, "DEVICE_COMPAT_ENROLL_TOKEN")
	}
	if target.DataPlane.BaseURL == "" {
		missing = append(missing, "DEVICE_COMPAT_PUBLIC_URL")
	}
	if target.DataPlane.Token == "" {
		missing = append(missing, "a token in DEVICE_COMPAT_TOKEN_FILE")
	}
	if len(missing) > 0 {
		log.Fatalf("device-compat enroll: missing %s", strings.Join(missing, ", "))
	}
	_, err = Enroll(target)
	if err != nil {
		log.Fatalf("device-compat enroll: %v", err)
	}
	log.Printf("device-compat enroll: registered with Hub %s; data plane %s",
		target.HubURL, target.DataPlane.BaseURL)
}

// VerifyEnrollment reports whether the Hub still knows this registration.
func VerifyEnrollment(target enrollTarget) (bool, error) {
	state, err := loadEnrollState(target.StateFile)
	if err != nil {
		return false, err
	}
	if state.RegistrationToken == "" {
		return false, nil
	}
	return registrationValid(target.HubURL, state.RegistrationToken), nil
}
