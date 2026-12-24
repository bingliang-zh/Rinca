package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"buf.build/go/protovalidate"
	pb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
)

func TestServiceConfigReloadKeepsLastGoodStateAndWaitsForOperations(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	path := filepath.Join(t.TempDir(), "services.json")
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	running, release := make(chan struct{}), make(chan struct{})
	defer close(release)
	fallback := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/inflight" {
			close(running)
			<-release
		}
		fmt.Fprint(w, "fallback")
	})
	live := newServiceRuntime(path, false, nil, fallback, pb.ControllerRole_CONTROLLER_ROLE_REBECCA, validator)
	dial := hardwareSurfaces{live: live}
	poll := func() { live.reload(ctx) }
	write := func(body string) {
		t.Helper()
		if err := writePrivate(path, []byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	poll()
	initial, changed := dial.current()
	if initial.control != nil || initial.engines == nil || len(initial.engines) != 0 {
		t.Fatal("missing file must announce an empty catalog and no controls")
	}
	write(`{"version":1,"deviceName":"Studio"}`)
	poll()
	initial, changed = dial.current()
	if initial.deviceName != "Studio" || initial.control != nil {
		t.Fatal("name-only config must update the device without enabling control")
	}
	req := httptest.NewRequest(http.MethodGet, "/models", nil)
	w := httptest.NewRecorder()
	live.ServeHTTP(w, req)
	if w.Body.String() != "fallback" {
		t.Fatal("missing file broke the existing inference handler")
	}
	write(`{"version":1,"deviceName":"bad\nname"}`)
	poll()
	if current, _ := dial.current(); current.deviceName != "Studio" {
		t.Fatal("invalid name replaced the current display name")
	}
	write(`{broken`)
	poll()
	select {
	case <-changed:
		t.Fatal("invalid config emitted capabilities")
	default:
	}
	config := func(name string) string {
		return fmt.Sprintf(`{"version":1,"services":[{"id":"engine","name":%q,"isLlm":true,"endpoint":"http://127.0.0.1:8081","commands":{"start":"exit 1","stop":"exit 1","status":"exit 3"}}]}`, name)
	}
	// Keep an inference request on the original handler during the swap.
	go live.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/inflight", nil))
	<-running
	write(config("first"))
	applied := make(chan struct{})
	go func() { poll(); close(applied) }()
	select {
	case <-applied:
	case <-time.After(3 * time.Second):
		t.Fatal("an in-flight inference request blocked the config swap")
	}
	first, next := dial.current()
	select {
	case <-changed:
	default:
		t.Fatal("first valid config did not notify live sessions")
	}
	if first.deviceName == "Studio" || first.control == nil || len(first.engines) != 1 || first.engines[0].Name != "first" {
		t.Fatalf("no control or engines after first write: %+v", first.engines)
	}
	manager := live.manager
	manager.mu.Lock()
	manager.busy[0] = true
	manager.mu.Unlock()
	write(config("second"))
	poll()
	select {
	case <-next:
		t.Fatal("replaced a manager with a pending operation")
	default:
	}
	manager.mu.Lock()
	manager.busy[0] = false
	manager.mu.Unlock()
	poll()
	second, _ := dial.current()
	if second.engines[0].Name != "second" {
		t.Fatal("reload did not apply once the operation settled")
	}
	write(`{"version":0}`)
	poll()
	current, _ := dial.current()
	if current.engines[0].Name != "second" {
		t.Fatal("invalid update dropped the last valid config")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	poll()
	current, _ = dial.current()
	if current.control != nil {
		t.Fatal("removing the config did not disable service control")
	}
}
