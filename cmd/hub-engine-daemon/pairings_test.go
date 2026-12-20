package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1/monitorv1connect"
)

// The pairing listener is data-plane only (spec 63): monitor and control
// retired with the inbound credentials, and one pairing's data token must
// never unlock another pairing's inference capacity.
func TestPairingListenerIsDataPlaneOnlyWithPerPairingCredentials(t *testing.T) {
	shared := compatSurfaces{
		data: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }),
		monitor: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			t.Error("pairing listener served the monitor surface")
			w.WriteHeader(204)
		}),
		control: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			t.Error("pairing listener served the control surface")
			w.WriteHeader(204)
		}),
	}
	bind := func(prefix string) (http.Handler, string) {
		dir := t.TempDir()
		data := strings.Repeat(prefix+"data", 12)
		if err := os.WriteFile(filepath.Join(dir, "data-token"), []byte(data+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		handler, err := bindPairing(dir, true, shared)
		if err != nil {
			t.Fatal(err)
		}
		return handler, data
	}
	a, first := bind("first")
	b, second := bind("second")
	call := func(handler http.Handler, path, token string, expected int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, path, nil)
		req.Header.Set("Authorization", "Bearer "+token)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != expected {
			t.Fatalf("%s returned %d, expected %d", path, response.Code, expected)
		}
	}
	for _, path := range []string{"/v1/models", "/v1/chat/completions"} {
		call(a, path, first, 204)
		call(b, path, second, 204)
		call(a, path, second, 401)
		call(b, path, first, 401)
	}
	// The retired hardware procedures are plain data-plane paths now: the
	// data handler owns them, and only the local dialer serves them for real.
	call(a, monitorv1connect.HardwareMonitorServiceGetSnapshotProcedure, first, 204)
}
