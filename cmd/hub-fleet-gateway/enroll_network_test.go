package main

import (
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strings"
	"testing"
)

func TestEnrollmentTransportDiagnostic(t *testing.T) {
	state := gatewayState(t)
	transport := roundTripperFunc(func(r *http.Request) (*http.Response, error) {
		return nil, fmt.Errorf("connection reset by peer\n%s %s", r.Header.Get("Authorization"), enrollToken)
	})
	_, err := Enroll(EnrollTarget{State: state, HubURL: "https://hub.test", EnrollmentToken: enrollToken, Transport: transport})
	if err == nil || !strings.Contains(err.Error(), "connection reset by peer") || strings.Contains(err.Error(), enrollToken) {
		t.Fatalf("missing or unsafe enrollment error: %v", err)
	}
	path := state.path("enrollment.log")
	data, readErr := os.ReadFile(path)
	line := string(data)
	if readErr != nil || !strings.Contains(line, "POST /api/fleet/enroll/tailnet-key") || !strings.Contains(line, "connection reset by peer") || strings.Contains(line, enrollToken) || strings.Count(line, "\n") != 1 {
		t.Fatalf("missing or unsafe diagnostic: %q (%v)", line, readErr)
	}
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal("expected a private enrollment log")
	}
}
