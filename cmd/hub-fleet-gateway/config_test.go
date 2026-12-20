// Gateway configuration and credential storage tests (spec 63): config.json
// holds what the operator configures, credentials.json holds what enrollment
// issued, both are written atomically with private permissions, and nothing
// that cannot be honoured is ever saved or loaded.

package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestNewStateRequiresAnAbsoluteHome(t *testing.T) {
	if _, err := NewState(filepath.Join("relative", "gateway")); err == nil {
		t.Error("a relative gateway home must be rejected")
	}
	home := filepath.Join(t.TempDir(), "gateway-home")
	state, err := NewState(home)
	if err != nil {
		t.Fatalf("NewState: %v", err)
	}
	if state.Home != home {
		t.Fatalf("home = %q, want %q", state.Home, home)
	}
	info, err := os.Stat(home)
	if err != nil {
		t.Fatalf("home directory: %v", err)
	}
	if info.Mode().Perm() != 0o700 {
		t.Errorf("home mode = %04o, want private 0700", info.Mode().Perm())
	}
	if !strings.HasSuffix(state.AppDirectory, filepath.Join("gateway-home", "app")) {
		t.Errorf("default app directory = %q, want the published app/ beside the state dir", state.AppDirectory)
	}
	statePath := filepath.Join(t.TempDir(), "afile")
	if err := os.WriteFile(statePath, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := NewState(statePath); err == nil {
		t.Error("a gateway home that is not a directory must be rejected")
	}
}

// TestStateDirectoryOverrides checks the environment seams the published
// layout and a source checkout use to point the Gateway at its programs.
func TestStateDirectoryOverrides(t *testing.T) {
	home := filepath.Join(t.TempDir(), "gateway-home")
	t.Setenv("HUB_FLEET_GATEWAY_APP_DIR", "/opt/hub/app")
	t.Setenv("HUB_FLEET_GATEWAY_BIN_DIR", "/opt/hub/bin")
	state, err := NewState(home)
	if err != nil {
		t.Fatalf("NewState: %v", err)
	}
	if state.AppDirectory != "/opt/hub/app" {
		t.Errorf("AppDirectory = %q", state.AppDirectory)
	}
	if state.BinaryDirectory() != "/opt/hub/bin" {
		t.Errorf("BinaryDirectory = %q", state.BinaryDirectory())
	}
	if state.PairingDir("hub-1") != filepath.Join(home, "pairings", "hub-1") ||
		state.TailnetDir("hub-1") != filepath.Join(home, "pairings", "hub-1", "tailscale") {
		t.Errorf("pairing node directories = %q %q", state.PairingDir("hub-1"), state.TailnetDir("hub-1"))
	}
}

// TestConfigRoundTrip covers multiple Hub pairings with their protocol pins
// and the operator's worker settings, exactly as `run` will read them back.
func TestConfigRoundTrip(t *testing.T) {
	state := gatewayState(t)
	want := Config{
		Version:                 configVersion,
		DefaultWorkingDirectory: t.TempDir(),
		Hubs: []Hub{
			{URL: "https://hub.example"},
			{URL: "https://other.example:8443", Protocol: "websocket"},
			{URL: "http://lan.example:3000", Protocol: "quic"},
		},
		NodePath:       "/usr/local/bin/node",
		AgentDirectory: "/Users/riko/.pi/agent",
	}
	if err := state.SaveConfig(want); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	got, err := state.LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if got.Version != configVersion {
		t.Errorf("version = %d, want %d", got.Version, configVersion)
	}
	got.Version = want.Version
	if got.DefaultWorkingDirectory != want.DefaultWorkingDirectory ||
		got.NodePath != want.NodePath || got.AgentDirectory != want.AgentDirectory {
		t.Fatalf("operator settings did not round-trip: %+v", got)
	}
	if len(got.Hubs) != len(want.Hubs) {
		t.Fatalf("hubs = %+v, want %+v", got.Hubs, want.Hubs)
	}
	for index := range want.Hubs {
		if got.Hubs[index] != want.Hubs[index] {
			t.Errorf("hub %d = %+v, want %+v", index, got.Hubs[index], want.Hubs[index])
		}
	}

	info, err := os.Stat(state.ConfigPath())
	if err != nil {
		t.Fatalf("config file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("config.json mode = %04o, want private 0600", info.Mode().Perm())
	}
	// The atomic write leaves no half-written configuration behind.
	leftovers, err := filepath.Glob(filepath.Join(state.Home, ".config.json.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(leftovers) != 0 {
		t.Errorf("atomic write left temporary files: %v", leftovers)
	}
	if got.workingDirectory() != want.DefaultWorkingDirectory {
		t.Errorf("workingDirectory() = %q", got.workingDirectory())
	}
}

// TestLoadConfigWithoutAFile: a gateway with no configuration is not broken —
// it just serves nothing until a Hub is enrolled.
func TestLoadConfigWithoutAFile(t *testing.T) {
	state := gatewayState(t)
	config, err := state.LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig with no config.json: %v", err)
	}
	if config.Version != configVersion || len(config.Hubs) != 0 {
		t.Errorf("empty configuration = %+v", config)
	}
	if pairings, err := state.LoadPairings(); err != nil || len(pairings) != 0 {
		t.Errorf("no credentials must load as no pairings: %+v %v", pairings, err)
	}
}

// TestInvalidConfigsRejected pins the shapes the Gateway refuses to save or
// load, so `run` never starts from a configuration it cannot honour.
func TestInvalidConfigsRejected(t *testing.T) {
	for name, config := range map[string]Config{
		"bad URL scheme":       {Hubs: []Hub{{URL: "ftp://hub.example"}}},
		"URL with a path":      {Hubs: []Hub{{URL: "https://hub.example/fleet"}}},
		"URL with credentials": {Hubs: []Hub{{URL: "https://user:pw@hub.example"}}},
		"URL without a scheme": {Hubs: []Hub{{URL: "hub.example"}}},
		"empty Hub URL":        {Hubs: []Hub{{}}},
		"unknown transport":    {Hubs: []Hub{{URL: "https://hub.example", Protocol: "http3"}}},
		"duplicate Hub": {Hubs: []Hub{
			{URL: "https://hub.example"}, {URL: "https://hub.example", Protocol: "quic"},
		}},
		"relative working directory": {
			DefaultWorkingDirectory: "pi-work", Hubs: []Hub{{URL: "https://hub.example"}},
		},
	} {
		t.Run(name, func(t *testing.T) {
			state := gatewayState(t)
			if err := state.SaveConfig(config); err == nil {
				t.Fatalf("SaveConfig accepted an invalid configuration (%+v)", config)
			}
			raw, err := json.Marshal(config)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(state.ConfigPath(), raw, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := state.LoadConfig(); err == nil {
				t.Errorf("LoadConfig accepted an invalid configuration (%s)", raw)
			}
		})
	}
}

// TestConfigVersionIsCheckedOnLoad: `SaveConfig` stamps the schema version this
// binary writes, so a foreign version is only catchable when the file is read
// back — and it must never be mistaken for "no Hubs configured".
func TestConfigVersionIsCheckedOnLoad(t *testing.T) {
	state := gatewayState(t)
	contents := `{"version":7,"hubs":[{"url":"https://hub.example"}]}`
	if err := os.WriteFile(state.ConfigPath(), []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := state.LoadConfig()
	if err == nil {
		t.Fatal("an unsupported configuration version must be an error")
	}
	if !strings.Contains(err.Error(), "version") {
		t.Errorf("unexpected failure: %v", err)
	}
}

// TestHubURLIsThePairingIdentity documents what a Hub URL may carry: the port
// is part of the pairing's identity, and a Hub URL stays an origin — the
// Gateway never rewrites it into a different address.
func TestHubURLIsThePairingIdentity(t *testing.T) {
	state := gatewayState(t)
	if err := state.SaveConfig(Config{Hubs: []Hub{
		{URL: "https://hub.example"},
		{URL: "http://lan.example:3000"},
	}}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	config, err := state.LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if len(config.Hubs) != 2 || config.Hubs[1].URL != "http://lan.example:3000" {
		t.Fatalf("hubs = %+v", config.Hubs)
	}
	if err := state.SavePairing("http://lan.example:3000", &Pairing{DeviceToken: deviceTokenA}); err != nil {
		t.Fatalf("SavePairing: %v", err)
	}
	pairings, err := state.LoadPairings()
	if err != nil || pairings["http://lan.example:3000"] == nil {
		t.Errorf("a port-qualified Hub must persist as its own pairing: %+v %v", pairings, err)
	}
}

// TestConfigFileMustBeReadable proves a corrupt configuration is reported,
// not silently replaced by an empty one: a bad file must never look like
// "no Hubs configured".
func TestConfigFileMustBeReadable(t *testing.T) {
	state := gatewayState(t)
	if err := os.WriteFile(state.ConfigPath(), []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := state.LoadConfig(); err == nil {
		t.Error("an unparseable config.json must be an error")
	}
}

// TestHubProtocolPinsStayNarrow documents the transport contract: an empty pin
// lets discovery choose, and only the two published transports are valid.
func TestHubProtocolPinsStayNarrow(t *testing.T) {
	state := gatewayState(t)
	if err := state.SaveConfig(Config{Hubs: []Hub{
		{URL: "https://hub.example"},
		{URL: "https://ws.example", Protocol: "websocket"},
		{URL: "https://q.example", Protocol: "quic"},
	}}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	config, err := state.LoadConfig()
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if config.Hubs[0].Protocol != "" {
		t.Error("an unpinned Hub must stay unpinned")
	}
}

// TestPairingRoundTrip covers the credential half of the state dir, including
// clearing one pairing while another keeps working (spec 63: an authoritative
// invalidation clears exactly that Hub's credential).
func TestPairingRoundTrip(t *testing.T) {
	state := gatewayState(t)
	first := &Pairing{DeviceToken: deviceTokenA, DialURL: "https://100.100.100.7", HubID: "hub-1"}
	second := &Pairing{DeviceToken: deviceTokenB}
	if err := state.SavePairing("https://first.example/", first); err != nil {
		t.Fatalf("SavePairing: %v", err)
	}
	if err := state.SavePairing(strings.TrimRight("https://second.example", "/"), second); err != nil {
		t.Fatalf("SavePairing: %v", err)
	}
	pairings, err := state.LoadPairings()
	if err != nil {
		t.Fatalf("LoadPairings: %v", err)
	}
	if len(pairings) != 2 || pairings["https://first.example"].DeviceToken != deviceTokenA ||
		pairings["https://second.example"].DeviceToken != deviceTokenB {
		t.Fatalf("persisted pairings = %+v", pairings)
	}
	info, err := os.Stat(state.CredentialsPath())
	if err != nil {
		t.Fatalf("credentials file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("credentials.json mode = %04o, want private 0600", info.Mode().Perm())
	}

	if err := state.ClearPairing("https://first.example"); err != nil {
		t.Fatalf("ClearPairing: %v", err)
	}
	pairings, err = state.LoadPairings()
	if err != nil {
		t.Fatalf("LoadPairings: %v", err)
	}
	if _, stale := pairings["https://first.example"]; stale {
		t.Error("the cleared pairing is still loaded")
	}
	if pairings["https://second.example"] == nil {
		t.Error("clearing one Hub must leave the other credential intact")
	}
	if err := state.ClearPairing("https://never-enrolled.example"); err != nil {
		t.Errorf("clearing an unknown Hub should be a no-op, got %v", err)
	}
}

// TestInvalidPairingsRejected: the device token is a credential with a fixed
// shape, and the Hub URL is the pairing's identity — both are validated on the
// way in and on the way back off disk.
func TestInvalidPairingsRejected(t *testing.T) {
	state := gatewayState(t)
	for name, pairing := range map[string]*Pairing{
		"empty token":     {},
		"token too short": {DeviceToken: deviceTokenA[:42]},
		"token too long":  {DeviceToken: deviceTokenA + "A"},
		"bad charset":     {DeviceToken: strings.Repeat("a", 42) + "_/"},
	} {
		if err := state.SavePairing("https://hub.example", pairing); err == nil {
			t.Errorf("SavePairing accepted a pairing with %s", name)
		}
	}
	if err := state.SavePairing("not-a-url", &Pairing{DeviceToken: deviceTokenA}); err == nil {
		t.Error("SavePairing accepted a Hub URL that is not an origin")
	}
	if err := state.SavePairing("https://hub.example", nil); err == nil {
		t.Error("SavePairing accepted a nil pairing")
	}
	if _, err := state.LoadPairings(); err != nil {
		t.Fatalf("no credentials yet: %v", err)
	}
	if err := os.WriteFile(state.CredentialsPath(), []byte(`{"version":1,"hubs":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if pairings, err := state.LoadPairings(); err != nil || len(pairings) != 0 {
		t.Errorf("an empty credential file must load as no pairings: %+v %v", pairings, err)
	}
	for name, contents := range map[string]string{
		"unparseable":     `{"version":`,
		"no hubs object":  `{"version":1}`,
		"malformed token": `{"version":1,"hubs":{"https://hub.example":{"deviceToken":"abc"}}}`,
		"malformed Hub":   `{"version":1,"hubs":{"hub.example":{"deviceToken":"` + deviceTokenA + `"}}}`,
	} {
		if err := os.WriteFile(state.CredentialsPath(), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := state.LoadPairings(); err == nil {
			t.Errorf("LoadPairings accepted a credential file that is %s", name)
		}
	}
}

// TestGatewayHomeFollowsTheEnvironment documents the one seam every subcommand
// shares: HUB_FLEET_GATEWAY_HOME is the state directory.
func TestGatewayHomeFollowsTheEnvironment(t *testing.T) {
	home := filepath.Join(t.TempDir(), "gateway-home")
	t.Setenv("HUB_FLEET_GATEWAY_HOME", "  "+home+"  ")
	if got := gatewayHome(); got != home {
		t.Errorf("gatewayHome() = %q, want %q", got, home)
	}
	t.Setenv("HUB_FLEET_GATEWAY_HOME", "")
	if got := gatewayHome(); filepath.Base(got) != ".hub-fleet-gateway" {
		t.Errorf("default gatewayHome() = %q, want ~/.hub-fleet-gateway", got)
	}
}

// TestWritePrivateJSONWritesWholePrivateFiles proves the storage invariant the
// credential file depends on: the file lands with private permissions and no
// temporary remains, and a destination the rename cannot take replaces nothing.
func TestWritePrivateJSONWritesWholePrivateFiles(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, "nested", "state.json")
	if err := writePrivateJSON(path, map[string]string{"deviceToken": deviceTokenA}); err != nil {
		t.Fatalf("writePrivateJSON: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("written file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("mode = %04o, want private 0600", info.Mode().Perm())
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !json.Valid(contents) || !strings.HasSuffix(string(contents), "}\n") {
		t.Errorf("the file is not a whole JSON document: %q", contents)
	}
	leftovers, err := filepath.Glob(filepath.Join(filepath.Dir(path), ".state.json.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(leftovers) != 0 {
		t.Errorf("the atomic write left temporary files: %v", leftovers)
	}
	// A directory in the destination's place cannot take the rename: that must
	// be an error, not a silently truncated credential file.
	blocked := filepath.Join(home, "blocked.json")
	if err := os.MkdirAll(filepath.Join(blocked, "inner"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateJSON(blocked, map[string]string{"deviceToken": deviceTokenA}); err == nil {
		t.Error("a destination that cannot take the rename must report the failure")
	}
	again, err := filepath.Glob(filepath.Join(home, ".blocked.json.*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(again) != 0 {
		t.Errorf("a failed write left temporary files: %v", again)
	}
}
