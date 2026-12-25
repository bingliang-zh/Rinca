// The gateway's local state: a Go-native configuration file, per-Hub pairing
// credentials, and the state directory layout (spec 63: one Go program with
// `hub-fleet-gateway enroll|run|upgrade`, state under `~/.hub-fleet-gateway`,
// overridable with HUB_FLEET_GATEWAY_HOME).
//
// config.json     — what the operator configures: the Hubs to connect to, the
//
//	protocol pin per Hub, and the working directory new Pi sessions use.
//
// credentials.json — what enrollment issued: the Hub-issued device token and,
//
//	on an auth-on Hub, the tailnet dial address the pairing must use for every
//	device request after redeem, plus the identity of the pairing's embedded
//	tailnet node. No enrollment token is ever retained (spec 63).
//
// pairings/<hubId>/tailscale — the embedded tailnet node state of one pairing.
//
// Both files are written atomically with private permissions; the credentials
// file never leaves the machine and never appears in a log line.

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
	"github.com/bingliang-zh/Rinca/internal/fleetgateway"
)

// hubURLPattern accepts a plain http(s) origin: no credentials, path, query or
// fragment, so a Hub URL doubles as the identity of a pairing. Credentials are
// excluded because the device surface authenticates with the device token
// alone: userinfo in a Hub URL would ride every request as basic auth.
var hubURLPattern = regexp.MustCompile(`^https?://[^/?#@\s]+$`)

// Hub is one configured pairing.
type Hub struct {
	// URL is the Hub origin the pairing enrolled against. On an auth-on Hub it
	// stays the bootstrap and re-enrollment address; device traffic uses the
	// persisted dial address instead (spec 63 mode binding).
	URL string `json:"url"`
	// Protocol optionally pins the device transport. WebSocket is the only
	// supported spelling; another value fails configuration validation
	// rather than silently selecting a transport the device cannot serve.
	Protocol string `json:"protocol,omitempty"`
}

// Config is the parsed config.json.
type Config struct {
	// Version is the configuration schema; only 1 exists.
	Version int `json:"version"`
	// DefaultWorkingDirectory is where new Pi sessions start.
	DefaultWorkingDirectory string `json:"defaultWorkingDirectory"`
	// Hubs are the pairings this gateway serves, in preference order.
	Hubs []Hub `json:"hubs"`
	// NodePath optionally pins the node executable that runs the Pi worker
	// sidecar. Empty resolves from the service PATH.
	NodePath string `json:"nodePath,omitempty"`
	// AgentDirectory optionally overrides the Pi agent directory
	// (PI_CODING_AGENT_DIR, else ~/.pi/agent) that owns session discovery.
	AgentDirectory string `json:"agentDirectory,omitempty"`
}

// Pairing is one Hub's enrolled credential.
type Pairing struct {
	// DeviceToken is the Hub-issued 43-character base64url credential.
	DeviceToken string `json:"deviceToken"`
	// DialURL is the Hub tailnet dial address published at redeem. Every
	// device-surface request after enrollment uses it, never the public
	// bootstrap URL; a tailnet outage means backoff, not a downgrade.
	DialURL  string                  `json:"dialUrl,omitempty"`
	DialPeer *enginetailnet.DialPeer `json:"dialPeer,omitempty"`
	// HubID and EnrollmentID name the pairing's embedded tailnet node so its
	// identity is stable across restarts and re-enrollments.
	HubID        string `json:"hubId,omitempty"`
	EnrollmentID string `json:"enrollmentId,omitempty"`
	// HeadscaleURL is the control plane the pairing node joined.
	HeadscaleURL string `json:"headscaleUrl,omitempty"`
	// BootstrapURL is the configured Hub origin this pairing enrolled against.
	// It stays the bootstrap and re-enrollment address; device traffic uses
	// DialURL (spec 63 mode binding).
	BootstrapURL string `json:"bootstrapUrl,omitempty"`
	// JoinKey is a still-unspent single-use admission key for the pairing node.
	JoinKey string `json:"joinKey,omitempty"`
}

// credentialFile is the parsed credentials.json.
type credentialFile struct {
	Version int                 `json:"version"`
	Hubs    map[string]*Pairing `json:"hubs"`
}

// State is the gateway's view of its own state directory.
type State struct {
	Home string
	// AppDirectory holds the unchanged Node Pi worker sidecar files. Published
	// releases keep them beside the Go binary, which is where a running gateway
	// finds them by default; HUB_FLEET_GATEWAY_APP_DIR overrides it.
	AppDirectory string
}

// NewState binds to the gateway home directory, creating it with private
// permissions.
func NewState(home string) (*State, error) {
	if !filepath.IsAbs(home) {
		return nil, fmt.Errorf("gateway home must be an absolute path: %q", home)
	}
	if err := os.MkdirAll(home, 0o700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(home)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("gateway home is not a directory: %s", home)
	}
	app := os.Getenv("HUB_FLEET_GATEWAY_APP_DIR")
	if app == "" {
		// The published layout keeps the sidecar program files in `app/` beside
		// the Gateway binary tree; a source checkout overrides it explicitly.
		app = filepath.Join(home, "app")
	}
	return &State{Home: home, AppDirectory: app}, nil
}

// BinaryDirectory is where the installed Gateway programs live: the release
// layout keeps one Go binary per platform here, under its published member
// name, so the installed tree digests identically to the Hub's archive.
func (s *State) BinaryDirectory() string {
	if value := os.Getenv("HUB_FLEET_GATEWAY_BIN_DIR"); value != "" {
		return value
	}
	return filepath.Join(s.Home, "bin")
}

func (s *State) path(name string) string { return filepath.Join(s.Home, name) }

// ConfigPath is where the operator configuration lives.
func (s *State) ConfigPath() string { return s.path("config.json") }

// CredentialsPath is where the enrolled device credentials live.
func (s *State) CredentialsPath() string { return s.path("credentials.json") }

// PairingDir is the embedded tailnet node directory of one pairing.
func (s *State) PairingDir(hubID string) string {
	return filepath.Join(s.Home, "pairings", hubID)
}

// TailnetDir is the embedded node state of one pairing. The gateway embeds the
// node itself; the host's Tailscale client is never consulted.
func (s *State) TailnetDir(hubID string) string {
	return filepath.Join(s.PairingDir(hubID), "tailscale")
}

// LoadConfig reads config.json. A missing file is an empty configuration: a
// gateway with no Hubs simply serves nothing until one is enrolled.
func (s *State) LoadConfig() (Config, error) {
	var config Config
	contents, err := os.ReadFile(s.ConfigPath())
	if errors.Is(err, os.ErrNotExist) {
		return Config{Version: configVersion}, nil
	}
	if err != nil {
		return config, err
	}
	if err := json.Unmarshal(contents, &config); err != nil {
		return config, fmt.Errorf("invalid Gateway configuration: %w", err)
	}
	if err := config.validate(); err != nil {
		return config, err
	}
	return config, nil
}

// SaveConfig writes the operator configuration atomically.
func (s *State) SaveConfig(config Config) error {
	config.Version = configVersion
	if err := config.validate(); err != nil {
		return err
	}
	return writePrivateJSON(s.ConfigPath(), config)
}

// LoadPairings reads the enrolled credentials, keyed by Hub URL.
func (s *State) LoadPairings() (map[string]*Pairing, error) {
	contents, err := os.ReadFile(s.CredentialsPath())
	if errors.Is(err, os.ErrNotExist) {
		return map[string]*Pairing{}, nil
	}
	if err != nil {
		return nil, err
	}
	var file credentialFile
	if err := json.Unmarshal(contents, &file); err != nil || file.Hubs == nil {
		return nil, errors.New("invalid Gateway credential file")
	}
	for raw, pairing := range file.Hubs {
		if !hubURLPattern.MatchString(raw) || pairing == nil || !fleetgateway.ValidDeviceToken(pairing.DeviceToken) {
			return nil, errors.New("invalid Gateway credential file")
		}
	}
	return file.Hubs, nil
}

// SavePairing records one Hub's credential and drops the one-time enrollment
// token, which is never retained (spec 63).
func (s *State) SavePairing(hubURL string, pairing *Pairing) error {
	hubURL = strings.TrimRight(hubURL, "/")
	if !hubURLPattern.MatchString(hubURL) || pairing == nil || !fleetgateway.ValidDeviceToken(pairing.DeviceToken) {
		return errors.New("invalid Gateway pairing")
	}
	pairings, err := s.LoadPairings()
	if err != nil {
		pairings = map[string]*Pairing{}
	}
	pairings[hubURL] = pairing
	return writePrivateJSON(s.CredentialsPath(), credentialFile{Version: configVersion, Hubs: pairings})
}

// ClearPairing retires one Hub's local credential after an authoritative
// invalidation or an unenroll; other pairings stay untouched (spec 63).
func (s *State) ClearPairing(hubURL string) error {
	hubURL = strings.TrimRight(hubURL, "/")
	pairings, err := s.LoadPairings()
	if err != nil || pairings[hubURL] == nil {
		return err
	}
	delete(pairings, hubURL)
	return writePrivateJSON(s.CredentialsPath(), credentialFile{Version: configVersion, Hubs: pairings})
}

const configVersion = 1

func (c Config) validate() error {
	if c.Version != 0 && c.Version != configVersion {
		return fmt.Errorf("unsupported Gateway configuration version %d", c.Version)
	}
	if c.DefaultWorkingDirectory != "" && !filepath.IsAbs(c.DefaultWorkingDirectory) {
		return errors.New("defaultWorkingDirectory must be an absolute path")
	}
	seen := map[string]bool{}
	for _, hub := range c.Hubs {
		if !hubURLPattern.MatchString(hub.URL) {
			return fmt.Errorf("invalid Hub URL %q", hub.URL)
		}
		if hub.Protocol != "" && hub.Protocol != "websocket" {
			return fmt.Errorf("Hub %s selects an unknown transport %q", hub.URL, hub.Protocol)
		}
		if seen[hub.URL] {
			return fmt.Errorf("duplicate Hub %s", hub.URL)
		}
		seen[hub.URL] = true
	}
	return nil
}

// workingDirectory is where new Pi sessions start. Pi sessions are device-wide:
// every connected Hub shares them, so one configured directory serves them all
// (spec 62).
func (c Config) workingDirectory() string {
	if c.DefaultWorkingDirectory != "" {
		return c.DefaultWorkingDirectory
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return home
}

// deviceURL is the address a pairing's device requests use: the persisted dial
// address on an auth-on Hub, the configured URL otherwise (spec 63).
func (p *Pairing) deviceURL(hubURL string) string {
	if p != nil && p.DialURL != "" {
		return strings.TrimRight(p.DialURL, "/")
	}
	return strings.TrimRight(hubURL, "/")
}

// managed reports whether the pairing must reach its Hub through the embedded
// tailnet node (spec 63 mode binding: an auth-on Hub publishes a dial address
// and device traffic is tailnet-only).
func (p *Pairing) managed() bool {
	if p == nil || p.DialURL == "" {
		return false
	}
	address, err := url.Parse(p.DialURL)
	return err == nil && address.Scheme == "http" && address.User == nil && address.Path == ""
}

// writePrivateJSON writes a private file atomically: a crash never leaves a
// half-written credential or configuration file.
func writePrivateJSON(path string, value any) error {
	contents, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer func() {
		_ = temporary.Close()
		_ = os.Remove(temporary.Name())
	}()
	if err := temporary.Chmod(0o600); err != nil {
		return err
	}
	if _, err := temporary.Write(append(contents, '\n')); err != nil {
		return err
	}
	if err := temporary.Sync(); err != nil {
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporary.Name(), path)
}
