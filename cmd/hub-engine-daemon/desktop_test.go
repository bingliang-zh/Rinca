package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSharedRuntime(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	for _, key := range strings.Fields(`HUB_ENGINE_MONITOR_ONLY HUB_ENGINE_SERVICES_CONFIG HUB_ENGINE_DEVICE_NAME HUB_ENGINE_PAIRINGS_DIR HARDWARE_MEMORY_ARCHITECTURE`) {
		t.Setenv(key, "")
	}
	t.Setenv("HARDWARE_MEMORY_ARCHITECTURE", "unified")
	token := strings.Repeat("x", 22)
	t.Setenv("TOKEN", token)
	t.Setenv("HUB_ENGINE_LOCAL_PORT", "invalid-obsolete-setting")
	t.Setenv("HUB_ENGINE_HUB_URL", "https://one.example")
	if err := configureRuntime(root, true); err != nil {
		t.Fatal(err)
	}
	original, err := readPrivate(filepath.Join(root, "runtime.json"), 4096)
	if err != nil || strings.Contains(string(original), token) || strings.Contains(string(original), "one.example") {
		t.Fatal("runtime leaked enrollment context", err)
	}
	t.Setenv("HUB_ENGINE_HUB_URL", "https://two.example")
	if err := configureRuntime(root, true); err != nil {
		t.Fatal(err)
	}
	current, _ := readPrivate(filepath.Join(root, "runtime.json"), 4096)
	if string(original) != string(current) || os.Getenv("HUB_ENGINE_PAIRINGS_DIR") != filepath.Join(root, "pairings") {
		t.Fatal("second Hub changed device settings")
	}
	if os.Getenv("HUB_ENGINE_MONITOR_ONLY") != "0" || servicesWatchPath() != filepath.Join(root, "engine-services.json") {
		t.Fatal("wrong configuration for idle device")
	}
	if err := writePrivate(servicesWatchPath(), []byte(`{"version":1,"deviceName":"Studio"}`)); err != nil {
		t.Fatal(err)
	}
	if err := configureRuntime(root, false); err != nil {
		t.Fatal(err)
	}
}

func TestRegistrationContext(t *testing.T) {
	token := strings.Repeat("x", 22)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.RequestURI() != "/engine/enroll/context" || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("unexpected registration request")
		}
		json.NewEncoder(w).Encode(map[string]string{"enrollmentId": "acf948b8-595e-42bb-b18e-0be35646ec45"})
	}))
	defer hub.Close()
	if _, err := registrationContext(hub.URL, token); err != nil {
		t.Fatal(err)
	}
	if _, err := registrationContext(hub.URL, strings.Repeat("x", 43)); err == nil {
		t.Fatal("accepted a device credential as a bootstrap token")
	}
}

func TestLANAddress(t *testing.T) {
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "192.168.1.5")
	if addr, err := desktopLANAddress(""); err != nil || addr != "192.168.1.5" {
		t.Fatal(addr, err)
	}
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "0.0.0.0")
	if _, err := desktopLANAddress(""); err == nil {
		t.Fatal("accepted wildcard LAN bind")
	}
}
