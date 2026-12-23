package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestDiscoverServicesConfig(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the enrollment config default is Linux-only")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", "")
	if got, err := servicesConfigPath(); got != "" || err != nil {
		t.Fatalf("missing config should leave control unconfigured: %q, %v", got, err)
	}
	path := filepath.Join(home, ".config", "rinca", "engine-services.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	if got, err := servicesConfigPath(); got != path || err != nil {
		t.Fatalf("default config wasn't selected: %q, %v", got, err)
	}
	override := filepath.Join(home, "custom.json")
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", override)
	if got, err := servicesConfigPath(); got != override || err != nil {
		t.Fatalf("explicit override did not win: %q, %v", got, err)
	}
}
