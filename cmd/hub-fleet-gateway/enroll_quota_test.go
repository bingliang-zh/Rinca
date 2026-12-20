package main

import (
	"net/http"
	"strings"
	"testing"
)

func TestEnrollDeviceQuotaExplainsRecovery(t *testing.T) {
	quota := enrollFailure(http.StatusConflict, []byte(`{"error":"device_quota_exceeded"}`)).Error()
	if !strings.Contains(quota, "remove an old device from Fleet → Devices") {
		t.Fatalf("quota guidance: %s", quota)
	}
	join := enrollFailure(http.StatusConflict, []byte(`{"error":"tailnet_registration_unverified"}`)).Error()
	if !strings.Contains(join, "verify the tailnet join") || strings.Contains(join, "remove an old device") {
		t.Fatalf("tailnet guidance: %s", join)
	}
}
