package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMissingServiceConfigExposesInferenceWithoutControl(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("HARDWARE_MEMORY_ARCHITECTURE", "host-only")
	t.Setenv("HUB_ENGINE_SERVICES_CONFIG", t.TempDir()+"/services.json")
	surfaces, err := engineSurfaces(false, nil)
	if err != nil || surfaces.control != nil || surfaces.monitor == nil || surfaces.data == nil {
		t.Fatalf("expected telemetry and inference, but no control: %v", err)
	}
	w := httptest.NewRecorder()
	surfaces.data.ServeHTTP(w, httptest.NewRequest("GET", "/v1/models", nil))
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("idle inference: %d", w.Code)
	}
}

func TestMonitorOnlyEngineDoesNotLoadControllerOrServeInference(t *testing.T) {
	t.Setenv("HARDWARE_MEMORY_ARCHITECTURE", "unified")
	t.Setenv("HARDWARE_CONTROL_ROLE", "invalid-controller-must-not-be-loaded")
	surfaces, err := engineSurfaces(true, nil)
	if err != nil {
		t.Fatal(err)
	}
	if surfaces.monitor == nil || surfaces.control != nil || surfaces.data != nil {
		t.Fatal("monitor-only runtime must expose only monitoring")
	}
	response := httptest.NewRecorder()
	surfaces.bind(nil, nil, nil).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/models", nil))
	if response.Code != http.StatusNotFound {
		t.Fatalf("monitor-only runtime exposed a data-plane route: status %d", response.Code)
	}
}
