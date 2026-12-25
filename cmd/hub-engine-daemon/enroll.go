// Direct Hub enrollment for the device data plane.
//
// The operator flow is one line on the device:
//
//	HUB_ENGINE_HUB_URL=https://ai.matrix.example.invalid \
//	HUB_ENGINE_ENROLL_TOKEN=<admin-generated token> \
//	HUB_ENGINE_PUBLIC_URL=http://<device>:8192 \
//	hub-engine-daemon enroll
//
// POST /engine/enroll consumes the one-time enrollment token and returns the
// Hub-generated device token (43-char base64url), independent of the
// data-plane token.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
	"github.com/bingliang-zh/Rinca/internal/privatefs"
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
	// MonitorOnly marks an explicitly restricted worker: on any network it
	// omits the data plane entirely — no base URL, no provider API key, no
	// self-host endpoint — while still dialing and reporting telemetry
	// (spec 63).
	MonitorOnly   bool             `json:"monitorOnly,omitempty"`
	DataPlane     *enrollDataPlane `json:"dataPlane,omitempty"`
	HubInstanceID string           `json:"hubInstanceId,omitempty"`
	// ContinuationProof authenticates a retried Tailnet admission on the
	// managed flow; it is a header, never a body field (spec 63).
	ContinuationProof string `json:"-"`
	// route reaches the Hub device surface through this pairing's tailnet
	// node on a managed pairing; nil only on the plain auth-off flow.
	route devicePlaneDial `json:"-"`
}

type enrollState struct {
	// DeviceToken is the Hub-generated credential, returned exactly once at
	// enrollment (spec 63); the agent persists it and re-presents it on every
	// dialed connection and status check.
	DeviceToken string `json:"device_token"`
	// DialURL is the Hub tailnet dial address published on auth-on redeem
	// (spec 63 mode binding). Every device-surface request after enrollment —
	// transports, connect, status — goes to this address, never to the public
	// bootstrap URL; a tailnet outage means backoff, never downgrade. auth-off
	// publishes nothing and requests keep using the bootstrap URL.
	DialURL  string                  `json:"dial_url,omitempty"`
	DialPeer *enginetailnet.DialPeer `json:"dial_peer,omitempty"`
}

// effectiveHubURL is the single address all post-enrollment device requests
// use: the persisted dial address on auth-on Hubs, the bootstrap URL
// otherwise (spec 63).
func (s enrollState) effectiveHubURL(bootstrapURL string) string {
	if s.DialURL != "" {
		return strings.TrimRight(s.DialURL, "/")
	}
	return strings.TrimRight(bootstrapURL, "/")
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

// Enroll consumes the one-time enrollment token and persists the Hub-issued
// device token. Installers that persist a continuation proof can replay a
// committed enrollment if the response was lost.
func Enroll(target enrollTarget) (string, error) {
	payload, err := json.Marshal(target)
	if err != nil {
		return "", err
	}
	// Prove the destination is writable before consuming the one-time token.
	temporary, err := os.CreateTemp(filepath.Dir(target.StateFile), ".hub-engine-registration-*")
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
		accepted, err = exchangeEnrollment(client, target.HubURL, target.ContinuationProof, payload)
		if err == nil {
			break
		}
		// A committed token is gone. Recover a lost reply with only the
		// independently persisted proof and the enrollment identifier.
		if id := os.Getenv("HUB_ENGINE_ENROLLMENT_ID"); id != "" && target.ContinuationProof != "" && !errors.Is(err, errReadiness) {
			recovery, _ := json.Marshal(map[string]string{"recoveryId": id})
			if recovered, recoveryErr := exchangeEnrollment(client, target.HubURL, target.ContinuationProof, recovery); recoveryErr == nil {
				accepted, err = recovered, nil
				break
			}
		}
		// A managed finalize lost on the wire is replayable: the Hub keeps
		// the token sealed to this continuation holder until the install
		// completes (spec 63), so retrying either completes or replays the
		// committed finalize. A structured readiness failure is sent only
		// before the token is consumed, so the enrollment stays re-usable
		// while this installation still owns its Tailnet node.
		retryable := errors.Is(err, errReadiness) || (target.ContinuationProof != "" && !errors.Is(err, errEnrollRejected))
		if !retryable || attempt >= 11 {
			break
		}
		time.Sleep(time.Second)
	}
	if err != nil {
		return "", err
	}
	if err := finalizeEnrollment(temporary, target.StateFile, accepted); err != nil {
		return "", err
	}
	return accepted.DeviceToken, nil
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

var errReadiness = errors.New("Hub could not verify device readiness")

// errEnrollRejected marks an authoritative HTTP reply that refused the
// enrollment; only transport-level failures may hide a committed finalize.
var errEnrollRejected = errors.New("the Hub refused the enrollment")

func exchangeEnrollment(client *http.Client, hubURL, continuation string, payload []byte) (enrollState, error) {
	var state enrollState
	request, err := http.NewRequest(http.MethodPost, hubURL+"/engine/enroll", bytes.NewReader(payload))
	if err != nil {
		return state, err
	}
	request.Header.Set("Content-Type", "application/json")
	if continuation != "" {
		request.Header.Set("X-Engine-Continuation", continuation)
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
		return state, fmt.Errorf("%w: enroll returned %d", errEnrollRejected, response.StatusCode)
	}
	if err := json.NewDecoder(body).Decode(&state); err != nil {
		return state, err
	}
	if !deviceTokenPattern.MatchString(state.DeviceToken) {
		return enrollState{}, fmt.Errorf("enroll returned no device token")
	}
	return state, nil
}

var installTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{22}$`)
var deviceTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// registrationValid checks the Hub device credential at the address the
// enrollment published for device traffic (spec 63 mode binding).
func registrationValid(hubURL, token string, route devicePlaneDial) bool {
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if transport := route.transport(); transport != nil {
		client.Transport = transport
	}
	request, err := http.NewRequest(http.MethodGet, hubURL+"/engine/status", nil)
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

// verifyEnrollmentStatus reports whether the stored device credential is
// accepted, plus whether the Hub answered authoritatively (an HTTP 401/204
// reply). A transport failure is never authoritative: transient failures keep
// the credential and the retry behaviour unchanged (spec 63).
func verifyEnrollmentStatus(target enrollTarget) (enrolled, authoritative bool) {
	state, err := loadEnrollState(target.StateFile)
	if err != nil || state.DeviceToken == "" {
		return false, false
	}
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if transport := target.route.transport(); transport != nil {
		client.Transport = transport
	}
	request, err := http.NewRequest(http.MethodGet, state.effectiveHubURL(target.HubURL)+"/engine/status", nil)
	if err != nil {
		return false, false
	}
	request.Header.Set("Authorization", "Bearer "+state.DeviceToken)
	response, err := client.Do(request)
	if err != nil {
		return false, false
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case http.StatusNoContent:
		return true, true
	case http.StatusUnauthorized:
		return false, true
	default:
		return false, false
	}
}

func enrollmentStatePath(service string) string {
	path := env("HUB_ENGINE_ENROLL_STATE_FILE", privatefs.UserPath(filepath.Join("Services", service, "enrollment.json")))
	if path == "" {
		log.Fatal("set HUB_ENGINE_ENROLL_STATE_FILE when no user home is available")
	}
	return path
}

// runEnrollCLI is the `hub-engine-daemon enroll` subcommand: read the env, enroll
// once, print the outcome. It is the whole operator flow.
func runEnrollCLI() {
	hostname, err := os.Hostname()
	if err != nil {
		log.Fatalf("hub-engine-daemon enroll: %v", err)
	}
	hostname, _, _ = strings.Cut(hostname, ".")
	target := enrollTarget{
		HubURL:            strings.TrimRight(os.Getenv("HUB_ENGINE_HUB_URL"), "/"),
		StateFile:         enrollmentStatePath("engine"),
		Token:             os.Getenv("HUB_ENGINE_ENROLL_TOKEN"),
		ContinuationProof: readFirstLine(os.Getenv("HUB_ENGINE_ENROLL_PROOF_FILE")),
		Hostname:          env("HUB_ENGINE_DEVICE_NAME", hostname),
		Platform:          enginePlatform(),
		// No detectable engine: enroll as monitor-only and omit the data
		// plane entirely (spec 63).
		MonitorOnly: os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1",
	}
	target.DataPlane = nil
	if !target.MonitorOnly {
		target.DataPlane = &enrollDataPlane{
			BaseURL: strings.TrimRight(os.Getenv("HUB_ENGINE_PUBLIC_URL"), "/"),
			Token:   readFirstLine(os.Getenv("HUB_ENGINE_TOKEN_FILE")),
		}
	}
	missing := []string{}
	if target.HubURL == "" {
		missing = append(missing, "HUB_ENGINE_HUB_URL")
	}
	if target.Token == "" {
		missing = append(missing, "HUB_ENGINE_ENROLL_TOKEN")
	}
	if !target.MonitorOnly {
		if target.DataPlane.BaseURL == "" {
			missing = append(missing, "HUB_ENGINE_PUBLIC_URL")
		}
		if target.DataPlane.Token == "" {
			missing = append(missing, "a token in HUB_ENGINE_TOKEN_FILE")
		}
	}
	if len(missing) > 0 {
		log.Fatalf("hub-engine-daemon enroll: missing %s", strings.Join(missing, ", "))
	}
	_, err = Enroll(target)
	if err != nil {
		log.Fatalf("hub-engine-daemon enroll: %v", err)
	}
	if target.MonitorOnly {
		log.Printf("hub-engine-daemon enroll: registered with Hub %s as a monitor-only device", target.HubURL)
		return
	}
	log.Printf("hub-engine-daemon enroll: registered with Hub %s; data plane %s",
		target.HubURL, target.DataPlane.BaseURL)
}

// VerifyEnrollment reports whether the Hub still knows this registration.
func VerifyEnrollment(target enrollTarget) (bool, error) {
	state, err := loadEnrollState(target.StateFile)
	if err != nil {
		return false, err
	}
	if state.DeviceToken == "" {
		return false, nil
	}
	return registrationValid(target.HubURL, state.DeviceToken, target.route), nil
}

// enrollDataPlane is the declared inference forwarding address plus the
// device-generated provider API key (spec 63).
type enrollDataPlane struct {
	BaseURL string `json:"baseUrl"`
	Token   string `json:"token"`
}
