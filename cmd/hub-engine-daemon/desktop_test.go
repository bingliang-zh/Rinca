package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDesktopLANCheckpoint(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HUB_ENGINE_HUB_URL", "http://192.168.1.4")
	for _, key := range strings.Fields(`HUB_ENGINE_HOST HUB_ENGINE_PORT HUB_ENGINE_DEVICE_NAME HUB_ENGINE_SERVICES_CONFIG
		HUB_ENGINE_LOCAL_PORT HARDWARE_MEMORY_ARCHITECTURE HUB_ENGINE_PAIRINGS_DIR
		HUB_ENGINE_BIND HUB_ENGINE_ENROLL_STATE_FILE HUB_ENGINE_ENROLL_PROOF_FILE HUB_ENGINE_TOKEN_FILE`) {
		t.Setenv(key, "")
	}
	t.Setenv("HUB_ENGINE_HUB_INSTANCE_ID", "")
	t.Setenv("HUB_ENGINE_ADDITIONAL_LAN", "")
	t.Setenv("HUB_ENGINE_ENROLL_TOKEN", strings.Repeat("x", 43))
	t.Setenv("HUB_ENGINE_MONITOR_ONLY", "1")
	if err := configureDesktop(root, "desktop-stage"); err != nil {
		t.Fatal(err)
	}
	proof := readFirstLine(filepath.Join(root, "continuation-token"))
	if len(proof) != 43 {
		t.Fatal("missing continuation")
	}
	b, err := readPrivate(filepath.Join(root, "runtime.json"), 4096)
	if err != nil || strings.Contains(string(b), os.Getenv("HUB_ENGINE_ENROLL_TOKEN")) {
		t.Fatal("unsafe checkpoint")
	}
	if err := configureDesktop(root, "desktop-stage"); err != nil || proof != readFirstLine(filepath.Join(root, "continuation-token")) {
		t.Fatal("retry changed proof", err)
	}
	t.Setenv("HUB_ENGINE_ENROLL_TOKEN", strings.Repeat("y", 43))
	for _, origin := range []string{"http://192.168.1.4", "https://second.example.test"} {
		t.Setenv("HUB_ENGINE_HUB_URL", origin)
		if err := configureDesktop(root, "desktop-stage"); err != nil || os.Getenv("HUB_ENGINE_ADDITIONAL_LAN") != "1" || os.Getenv("HUB_ENGINE_HUB_URL") != origin {
			t.Fatal("new command did not select a separate LAN slot", err)
		}
		if proof != readFirstLine(filepath.Join(root, "continuation-token")) || primaryLANOrigin(root) != "http://192.168.1.4" {
			t.Fatal("changed the pending primary registration")
		}
	}
}

func TestDesktopServicesAfterEnrollment(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HUB_ENGINE_MONITOR_ONLY", "0")
	for _, key := range strings.Fields(`HUB_ENGINE_HOST HUB_ENGINE_PORT HUB_ENGINE_DEVICE_NAME HUB_ENGINE_SERVICES_CONFIG
		HUB_ENGINE_LOCAL_PORT HARDWARE_MEMORY_ARCHITECTURE HUB_ENGINE_PAIRINGS_DIR
		HUB_ENGINE_HUB_URL HUB_ENGINE_BIND HUB_ENGINE_PUBLIC_URL HUB_ENGINE_ENROLL_STATE_FILE
		HUB_ENGINE_ENROLL_PROOF_FILE HUB_ENGINE_TOKEN_FILE`) {
		t.Setenv(key, "")
	}
	if hint := desktopServicesHint(root, "https://hub.example/"); !strings.Contains(hint, "https://hub.example/engine/services/SKILL.md") || !strings.Contains(hint, desktopServicesPath(root)) {
		t.Fatalf("missing desktop guidance: %q", hint)
	}
	if err := writePrivate(filepath.Join(root, "runtime.json"), []byte(`{"Name":"test","Memory":"host-only","LocalPort":8080}`)); err != nil {
		t.Fatal(err)
	}
	path := desktopServicesPath(root)
	if err := configureDesktop(root, "desktop-run"); err != nil || servicesWatchPath() != path {
		t.Fatalf("desktop did not subscribe to the missing config path: %v", err)
	}
	if err := writePrivate(path, []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	if err := configureDesktop(root, "desktop-run"); err != nil || os.Getenv("HUB_ENGINE_SERVICES_CONFIG") != path || desktopServicesHint(root, "https://hub.example") != "" {
		t.Fatalf("desktop did not keep watching the same path after the file appeared: %v", err)
	}
}

func TestDesktopIdleInferenceHost(t *testing.T) {
	t.Setenv("HUB_ENGINE_MONITOR_ONLY", "")
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", "")
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "192.168.1.5")
	t.Setenv("HUB_ENGINE_LOCAL_PORT", "invalid-legacy-value")
	t.Setenv("HARDWARE_MEMORY_ARCHITECTURE", "unified")
	cfg, err := newDesktopConfig(t.TempDir(), false)
	if err != nil || cfg.MonitorOnly || cfg.Bind == "" || cfg.Memory != "unified" {
		t.Fatalf("no models should not downgrade an inference device: %v", err)
	}
}

func TestDesktopLocalEngine(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_, _ = w.Write([]byte(`{"data":[{"id":"demo"}]}`))
		}
	}))
	defer s.Close()
	t.Setenv("HUB_ENGINE_LOCAL_PORT", strings.TrimPrefix(s.URL, "http://127.0.0.1:"))
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", "")
	t.Setenv("HUB_ENGINE_MONITOR_ONLY", "")
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "192.168.1.5")
	root := t.TempDir()
	cfg, err := newDesktopConfig(root, false)
	if err != nil || cfg.MonitorOnly || cfg.Bind != "192.168.1.5" {
		t.Fatalf("engine not selected: %+v %v", cfg, err)
	}
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "0.0.0.0")
	if _, err := newDesktopConfig(root, false); err == nil {
		t.Fatal("accepted wildcard LAN bind")
	}
}
