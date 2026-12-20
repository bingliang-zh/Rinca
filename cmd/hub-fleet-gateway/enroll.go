// `hub-fleet-gateway enroll` — the one-line device enrollment of spec 63.
//
// The operator mints a single-use enrollment code in the Fleet UI and pipes it
// on stdin (never an argument or an environment variable). Enroll then
//
//  1. asks the Hub for tailnet admission when the Hub manages a Headscale
//     (`POST /api/fleet/enroll/tailnet-key`: a single-use PreAuthKey plus its
//     login URL, tagged server-side for this enrollment's owner); an auth-off
//     Hub answers 404 and enrollment proceeds plain;
//  2. joins the Hub tailnet with the pairing's own embedded node — never the
//     host's Tailscale client — and reads the joined tailnet address;
//  3. redeems at `POST /api/fleet/enroll` with hostname, platform and, on a
//     managed Hub, that tailnet address; the Hub verifies the tagged node owns
//     the address before issuing an inactive credential;
//  4. saves a staged pairing and confirms on the device surface, which checks
//     the protocol version and consumes the code atomically with activation.
//
// The raw enrollment code is never retained; a fingerprint permits a retry
// with the same code to resume an interrupted confirmation.

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"runtime"
	"strings"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/fleetgateway"
)

const (
	enrollTimeout      = 20 * time.Second
	tailnetJoinTimeout = 90 * time.Second
)

// fleetProtocolVersion is the device protocol version this binary speaks.
const fleetProtocolVersion = fleetgateway.ProtocolVersion

// admissionKeyPattern is the single-use PreAuthKey shape the Hub issues.
var admissionKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{24,256}$`)

// cgnatPrefix is the tailnet address family a joined pairing node reports.
var cgnatPrefix = netip.MustParsePrefix("100.64.0.0/10")

// TailnetJoiner brings one pairing's embedded tailnet node online and reports
// its tailnet address. Production opens the embedded node; tests inject a fake.
type TailnetJoiner interface {
	Join(ctx context.Context, pairing *Pairing, key string) (netip.Addr, error)
	// Route returns the dialer that reaches the pairing's Hub device surface
	// through its node — the same route `run` installs for every request.
	Route(ctx context.Context, pairing *Pairing) (fleetgateway.TailnetDial, error)
	// DeviceTransport routes the pairing's device-surface HTTP requests
	// through its node; production builds it from Route, tests inject a
	// stand-in that reaches an in-process Hub.
	DeviceTransport(ctx context.Context, pairing *Pairing) (http.RoundTripper, error)
}

// EnrollTarget is one enrollment request.
type EnrollTarget struct {
	HubURL          string
	EnrollmentToken string
	State           *State
	Node            TailnetJoiner
	// Log records one enrollment status line; production output stays one line.
	Log func(string)
	// Transport routes the Gateway's own requests. A managed pairing reaches
	// its Hub only through the pairing's embedded tailnet node (spec 63 mode
	// binding), so this is where that route is supplied; tests inject a
	// stand-in for the node and the ceremony runs with no network at all.
	// Empty reaches the Hub directly.
	Transport http.RoundTripper
}

// enrollReply is the Hub redeem response.
type enrollReply struct {
	DeviceToken string `json:"device_token"`
	DialURL     string `json:"dial_url,omitempty"`
}

// tailnetAdmission is the `POST /api/fleet/enroll/tailnet-key` reply.
type tailnetAdmission struct {
	LoginURL string `json:"login_url"`
	Key      string `json:"key"`
}

// Enroll performs the enrollment ceremony and persists the pairing.
func Enroll(target EnrollTarget) (*Pairing, error) {
	hubURL := strings.TrimRight(target.HubURL, "/")
	if !hubURLPattern.MatchString(hubURL) {
		return nil, fmt.Errorf("invalid Hub URL %q", target.HubURL)
	}
	logf := target.Log
	if logf == nil {
		logf = func(string) {}
	}
	hostname, err := os.Hostname()
	if err != nil {
		return nil, err
	}
	hostname, _, _ = strings.Cut(hostname, ".")
	platform, err := devicePlatform(runtime.GOOS)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: enrollTimeout, Transport: target.Transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	enrollmentToken := strings.TrimSpace(target.EnrollmentToken)
	if enrollmentToken != "" && !fleetgateway.ValidDeviceToken(enrollmentToken) {
		return nil, errors.New("invalid enrollment token")
	}
	// Prove the destination is writable before consuming the one-time token.
	if err := probeWritable(target.State.Home); err != nil {
		return nil, err
	}
	var stagePath, fingerprint string
	if enrollmentToken != "" {
		stagePath = target.State.path(fmt.Sprintf("pending-enroll-%x.json", sha256.Sum256([]byte(hubURL))))
		fingerprint = fmt.Sprintf("%x", sha256.Sum256([]byte(enrollmentToken)))
		if contents, err := os.ReadFile(stagePath); err == nil {
			var staged stagedEnrollment
			if json.Unmarshal(contents, &staged) != nil || staged.Pairing == nil || staged.Pairing.BootstrapURL != hubURL ||
				!fleetgateway.ValidDeviceToken(staged.Pairing.DeviceToken) {
				return nil, errors.New("invalid staged enrollment")
			}
			if staged.Fingerprint == fingerprint {
				status, err := confirmEnrollment(target, client, staged.Pairing, hostname, platform)
				if status != http.StatusUnauthorized {
					if err != nil {
						return nil, err
					}
					return saveEnrollment(target.State, hubURL, stagePath, staged.Pairing, logf)
				}
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
	}
	pairing := &Pairing{BootstrapURL: hubURL}
	var tailnetAddress string
	if enrollmentToken != "" {
		admission, err := requestAdmission(client, hubURL, enrollmentToken)
		if err != nil {
			return nil, err
		}
		if admission != nil {
			if target.Node == nil {
				return nil, errors.New("this Hub requires a tailnet join; the Gateway has no embedded tailnet node")
			}
			pairing.HeadscaleURL = admission.LoginURL
			joinCtx, cancel := context.WithTimeout(context.Background(), tailnetJoinTimeout)
			defer cancel()
			address, err := target.Node.Join(joinCtx, pairing, admission.Key)
			if err != nil {
				return nil, fmt.Errorf("the Hub tailnet join failed: %w", err)
			}
			if !cgnatPrefix.Contains(address) {
				return nil, errors.New("the pairing node has no supported tailnet address")
			}
			tailnetAddress = address.String()
			// Keep the spent key beside the pairing so an interrupted install
			// can resume the same node instead of requesting a new admission.
			pairing.JoinKey = admission.Key
		}
	}
	body := map[string]any{"hostname": hostname, "platform": platform}
	if tailnetAddress != "" {
		body["tailnetAddress"] = tailnetAddress
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	request, err := http.NewRequest(http.MethodPost, hubURL+"/api/fleet/enroll", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	if enrollmentToken != "" {
		request.Header.Set("Authorization", "Bearer "+enrollmentToken)
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, errors.New("could not reach the Hub")
	}
	defer response.Body.Close()
	contents, err := io.ReadAll(io.LimitReader(response.Body, 16*1024))
	if err != nil {
		return nil, errors.New("the Hub enrollment reply was unreadable")
	}
	if response.StatusCode != http.StatusOK {
		return nil, enrollFailure(response.StatusCode, contents)
	}
	var accepted enrollReply
	if json.Unmarshal(contents, &accepted) != nil || !fleetgateway.ValidDeviceToken(accepted.DeviceToken) {
		return nil, errors.New("invalid enrollment response")
	}
	pairing.DeviceToken = accepted.DeviceToken
	pairing.DialURL = strings.TrimRight(accepted.DialURL, "/")
	if pairing.HeadscaleURL != "" && !pairing.managed() {
		return nil, errors.New("the Hub did not publish a managed device address")
	}
	if enrollmentToken != "" {
		if err := writePrivateJSON(stagePath, stagedEnrollment{Fingerprint: fingerprint, Pairing: pairing}); err != nil {
			return nil, err
		}
		if _, err := confirmEnrollment(target, client, pairing, hostname, platform); err != nil {
			return nil, err
		}
	} else {
		discovery, err := fleetgateway.DiscoverTransports(context.Background(), client, pairing.deviceURL(hubURL), pairing.DeviceToken)
		if err != nil {
			return nil, err
		}
		if discovery.ProtocolVersion != fleetProtocolVersion {
			return nil, protocolMismatch(discovery.ProtocolVersion)
		}
	}
	return saveEnrollment(target.State, hubURL, stagePath, pairing, logf)
}

type stagedEnrollment struct {
	Fingerprint string   `json:"fingerprint"`
	Pairing     *Pairing `json:"pairing"`
}

func confirmEnrollment(target EnrollTarget, client *http.Client, pairing *Pairing, hostname, platform string) (int, error) {
	if pairing.managed() && target.Transport == nil {
		if target.Node == nil {
			return 0, errors.New("the pairing has no embedded tailnet node")
		}
		routeCtx, cancel := context.WithTimeout(context.Background(), tailnetJoinTimeout)
		defer cancel()
		transport, err := target.Node.DeviceTransport(routeCtx, pairing)
		if err != nil || transport == nil {
			return 0, errors.New("the pairing node could not route its enrollment confirmation")
		}
		client = &http.Client{Timeout: enrollTimeout, Transport: transport, CheckRedirect: client.CheckRedirect}
		defer client.CloseIdleConnections()
	}
	payload, _ := json.Marshal(map[string]any{"hostname": hostname, "platform": platform, "protocol_version": fleetProtocolVersion})
	request, err := http.NewRequest(http.MethodPost, pairing.deviceURL(pairing.BootstrapURL)+"/api/fleet/device/confirm-enrollment", bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	request.Header.Set("Authorization", "Bearer "+pairing.DeviceToken)
	request.Header.Set("Content-Type", "application/json")
	response, err := client.Do(request)
	if err != nil {
		return 0, errors.New("could not confirm enrollment with the Hub; retry the same enrollment command")
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNoContent {
		return response.StatusCode, nil
	}
	body, _ := io.ReadAll(io.LimitReader(response.Body, 16*1024))
	return response.StatusCode, enrollFailure(response.StatusCode, body)
}

func saveEnrollment(state *State, hubURL, stagePath string, pairing *Pairing, logf func(string)) (*Pairing, error) {
	if err := state.SavePairing(hubURL, pairing); err != nil {
		return nil, err
	}
	if stagePath != "" {
		_ = os.Remove(stagePath)
	}
	logf("enrolled with the Hub")
	return pairing, nil
}

func protocolMismatch(found int) error {
	return fmt.Errorf("hub protocol version %d is unsupported; upgrade the agent and re-enroll", found)
}

// enrollFailure maps a redeem failure to a message carrying no token or path.
func enrollFailure(status int, body []byte) error {
	switch status {
	case http.StatusUnauthorized:
		return errors.New("the enrollment token was rejected or has expired; request a new one from the Hub")
	case http.StatusConflict:
		var reply struct {
			Error string `json:"error"`
		}
		if json.Unmarshal(body, &reply) == nil {
			switch reply.Error {
			case "device_quota_exceeded":
				return errors.New("the Fleet device limit was reached; remove an old device from Fleet → Devices, then retry enrollment")
			case "protocol_version_mismatch":
				return errors.New("the Hub protocol version is unsupported; upgrade the agent and re-enroll")
			}
		}
		return errors.New("the Hub could not verify the tailnet join; retry enrollment")
	case http.StatusServiceUnavailable:
		return errors.New("the Hub could not complete the enrollment right now; try again")
	default:
		return fmt.Errorf("the Hub refused enrollment (HTTP %d)", status)
	}
}

// requestAdmission asks for the pairing's tailnet admission. A 404 means the
// Hub manages no Headscale: enrollment continues plain.
func requestAdmission(client *http.Client, hubURL, enrollmentToken string) (*tailnetAdmission, error) {
	request, err := http.NewRequest(http.MethodPost, hubURL+"/api/fleet/enroll/tailnet-key", nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+enrollmentToken)
	response, err := client.Do(request)
	if err != nil {
		return nil, errors.New("could not reach the Hub")
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusNotFound {
		return nil, nil
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("tailnet admission refused (HTTP %d)", response.StatusCode)
	}
	var admission tailnetAdmission
	if json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&admission) != nil {
		return nil, errors.New("invalid tailnet admission response")
	}
	if !validLoginURL(admission.LoginURL) || !admissionKeyPattern.MatchString(admission.Key) {
		return nil, errors.New("invalid tailnet admission response")
	}
	return &admission, nil
}

// validLoginURL accepts only a bare https origin: the login server identity,
// never a path an attacker controls.
func validLoginURL(value string) bool {
	if !strings.HasPrefix(value, "https://") {
		return false
	}
	rest := strings.TrimPrefix(value, "https://")
	return rest != "" && !strings.ContainsAny(rest, "/ \t\n\r")
}

// devicePlatform maps the host OS to the Hub's platform enum.
func devicePlatform(goos string) (string, error) {
	switch goos {
	case "darwin":
		return "macOS", nil
	case "linux":
		return "Linux", nil
	case "windows":
		return "Windows", nil
	default:
		return "", fmt.Errorf("unsupported platform %s", goos)
	}
}

// enrollCLI is the `hub-fleet-gateway enroll <hub-url>` subcommand: the token
// rides stdin, the outcome is one line of output.
func enrollCLI(state *State, args []string) error {
	if len(args) < 1 || args[0] == "" {
		return errors.New("usage: hub-fleet-gateway enroll <hub-url> (enrollment token on stdin)")
	}
	token, err := readEnrollmentToken()
	if err != nil {
		return err
	}
	target := EnrollTarget{
		HubURL:          args[0],
		EnrollmentToken: token,
		State:           state,
		Node:            newStateNode(state),
	}
	if _, err := Enroll(target); err != nil {
		return err
	}
	if err := rememberHub(state, args[0]); err != nil {
		return err
	}
	fmt.Println("Device enrolled.")
	return nil
}

// rememberHub adds the enrolled Hub to the configuration, preserving everything
// the operator already configured.
func rememberHub(state *State, hubURL string) error {
	hubURL = strings.TrimRight(hubURL, "/")
	config, err := state.LoadConfig()
	if err != nil {
		return err
	}
	for _, hub := range config.Hubs {
		if hub.URL == hubURL {
			return nil
		}
	}
	config.Hubs = append(config.Hubs, Hub{URL: hubURL})
	return state.SaveConfig(config)
}

// readEnrollmentToken reads the piped one-time token. Empty stdin is legal: an
// auth-off (trusted-LAN) Hub enrolls with no credential.
func readEnrollmentToken() (string, error) {
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice != 0 {
		return "", nil
	}
	contents, err := io.ReadAll(io.LimitReader(os.Stdin, 4096))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(contents)), nil
}
