package main

import (
	"path/filepath"
	"testing"
)

func TestDiscoverServicesConfig(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", "")
	path := filepath.Join(home, ".rinca", "engine", "engine-services.json")
	if got := servicesWatchPath(); got != path {
		t.Fatalf("watch should use the default path even while missing: %q", got)
	}
	override := filepath.Join(home, "custom.json")
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", override)
	if got := servicesWatchPath(); got != override {
		t.Fatalf("explicit override did not win: %q", got)
	}
}
