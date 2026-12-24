package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestUnifyLegacyEngineRegistrations(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	root := filepath.Join(home, ".rinca", "engine")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	save := func(path, body string) {
		t.Helper()
		p := filepath.Join(home, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := writePrivate(p, []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	origin := "https://hub.example.test"
	save(".hub-engine-daemon/hub-engine-daemon.env", "HUB_ENGINE_BIND=192.168.1.55\nHUB_ENGINE_HUB_URL="+origin+"\n")
	save(".hub-engine-daemon/enrollment.json", `{"device_token":"`+strings.Repeat("x", 43)+`"}`)
	save(".hub-engine-daemon/data-token", strings.Repeat("y", 64))
	save(".hub-engine-daemon-managed/pairings/other/tailscale/state", "original")
	save(".config/rinca/engine-services.json", `{"version":1,"deviceName":"Studio"}`)
	var cfg runtimeConfig
	if err := importLegacy(root, &cfg); err != nil {
		t.Fatal(err)
	}
	slots := lanSlots(root)
	if len(slots) != 1 || slots[0].Origin != origin || slots[0].Bind != "192.168.1.55" {
		t.Fatal("LAN slot not imported")
	}
	data, err := readPrivate(slots[0].stateFile, 4096)
	var state enrollState
	if err != nil || json.Unmarshal(data, &state) != nil || state.DeviceToken != strings.Repeat("x", 43) {
		t.Fatal("missing LAN state")
	}
	if readFirstLine(filepath.Join(root, "pairings", "other", "tailscale", "state")) != "original" {
		t.Fatal("missing managed state")
	}
	if !strings.Contains(readFirstLine(filepath.Join(root, "engine-services.json")), "Studio") {
		t.Fatal("missing services")
	}
}
