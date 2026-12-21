package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/devicecompat"
)

func TestMonitorOnlyEngineDoesNotLoadControllerOrServeInference(t *testing.T) {
	t.Setenv("HARDWARE_MEMORY_ARCHITECTURE", "unified")
	t.Setenv("HARDWARE_CONTROL_ROLE", "invalid-controller-must-not-be-loaded")
	t.Setenv("HUB_ENGINE_STATIC_PROFILE", "")
	surfaces, err := engineSurfaces(devicecompat.HostSpark, true, nil)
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
