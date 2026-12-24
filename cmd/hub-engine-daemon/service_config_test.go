package main

import (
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
	path := filepath.Join(home, ".config", "rinca", "engine-services.json")
	if got := servicesWatchPath(); got != path {
		t.Fatalf("watch should use the default path even while missing: %q", got)
	}
	override := filepath.Join(home, "custom.json")
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", override)
	if got := servicesWatchPath(); got != override {
		t.Fatalf("explicit override did not win: %q", got)
	}
}
