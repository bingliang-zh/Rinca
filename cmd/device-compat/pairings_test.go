package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1/controlv1connect"
	"github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1/monitorv1connect"
)

func TestPairingHandlersShareControllerButDoNotShareCredentials(t *testing.T) {
	var switches atomic.Int64
	shared := compatSurfaces{
		data:    http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }),
		monitor: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }),
		control: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
			if req.URL.Path == controlv1connect.HardwareControlServiceSetModeProcedure && switches.Add(1) != 1 {
				w.WriteHeader(http.StatusConflict)
				return
			}
			w.WriteHeader(204)
		}),
	}
	bind := func(prefix string) (http.Handler, []string) {
		dir := t.TempDir()
		credentials := []string{
			strings.Repeat(prefix+"data", 12), strings.Repeat(prefix+"monitor", 8), strings.Repeat(prefix+"control", 8),
		}
		for i, name := range []string{"data-token", "monitor-token", "control-token"} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte(credentials[i]+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		handler, err := bindPairing(dir, true, shared)
		if err != nil {
			t.Fatal(err)
		}
		return handler, credentials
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
	paths := []string{"/v1/models", monitorv1connect.HardwareMonitorServiceGetSnapshotProcedure, controlv1connect.HardwareControlServiceGetStatusProcedure}
	for i, path := range paths {
		call(a, path, first[i], 204)
		call(b, path, second[i], 204)
		call(a, path, second[i], 401)
		call(b, path, first[i], 401)
		call(b, path, second[(i+1)%3], 401)
	}
	call(a, controlv1connect.HardwareControlServiceSetModeProcedure, first[2], 204)
	call(b, controlv1connect.HardwareControlServiceSetModeProcedure, second[2], http.StatusConflict)
	call(b, controlv1connect.HardwareControlServiceSetModeProcedure, first[2], 401)
	if switches.Load() != 2 {
		t.Fatalf("unauthorized switch reached shared controller")
	}
}
