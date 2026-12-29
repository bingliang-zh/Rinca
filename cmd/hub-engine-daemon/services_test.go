package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"buf.build/go/protovalidate"
	pb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	"github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1/controlv1connect"
)

func TestServiceTemplates(t *testing.T) {
	for _, unified := range []bool{false, true} {
		name := "config.example.json"
		if unified {
			name = "config.unified.example.json"
		}
		data, err := os.ReadFile("../../deploy/host-services/templates/" + name)
		if err != nil {
			t.Fatal(err)
		}
		cfg, err := parseServices(data, unified)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = parseServices(data, !unified); err == nil {
			t.Fatal("architecture mismatch accepted")
		}
		if !unified {
			for _, invalid := range []string{
				strings.Replace(string(data), `"secondary"`, `"primary"`, 1),
				strings.Replace(string(data), "memoryBudget", "memory", 1),
				strings.Replace(string(data), "127.0.0.1", "other", 1),
				strings.Replace(string(data), "8081", "8080", 1),
				strings.Replace(string(data), "24576", "null", 1),
				strings.Replace(string(data), `"version": 1`, `"version":1,"version":1`, 1),
			} {
				if _, err := parseServices([]byte(invalid), false); err == nil {
					t.Fatal("invalid configuration accepted")
				}
			}
			m := newServices(cfg, nil)
			if len(m.engines) != 2 || m.engines["speech"] != nil {
				t.Fatal("non-LLM endpoint exposed")
			}
		}
	}
}

func TestModelReadinessEvents(t *testing.T) {
	m := newServices(servicesConfig{Services: []localService{{ID: "model", IsLLM: true}, {ID: "other"}}}, nil)
	changed := make(chan struct{}, 1)
	m.catalogChanged = changed
	m.rows[0].Error = "operation_timeout"
	for _, step := range []struct {
		i              int
		state, backend string
		want           bool
	}{
		{0, "stopped", "", false}, {0, "running", "not_ready", false},
		{0, "running", "TensorFold", true}, {0, "running", "TensorFold", false},
		{1, "running", "", false}, {0, "stopped", "", true},
	} {
		m.observed(step.i, step.state, step.backend)
		if step.i == 0 && step.state == "running" && step.backend == "TensorFold" && m.rows[0].Error != "" {
			t.Fatalf("stale error not cleared on ready: %q", m.rows[0].Error)
		}
		select {
		case <-changed:
			if !step.want {
				t.Fatalf("redundant refresh: %+v", step)
			}
		default:
			if step.want {
				t.Fatalf("missing refresh: %+v", step)
			}
		}
	}
}

func TestManualAdmission(t *testing.T) {
	cfg := servicesConfig{Headroom: budget{"ramMiB": 2}, Services: []localService{
		{ID: "a", MemoryBudget: budget{"ramMiB": 6}},
		{ID: "b", MemoryBudget: budget{"ramMiB": 6}, Commands: map[string]string{"start": "sleep 0.1", "status": "true"}},
	}}
	m := newServices(cfg, nil)
	free := uint32(8)
	m.measure = func() []*pb.MemoryPool { return []*pb.MemoryPool{{Kind: "ramMiB", Free: &free}} }
	m.rows[0].State = "starting"
	m.rows[1].State = "stopped"
	if _, code := m.apply(&pb.ServiceAction{Id: "b", Action: "start"}); code != "insufficient_memory" {
		t.Fatal(code)
	}
	if _, code := m.apply(&pb.ServiceAction{Id: "b", Action: "exec"}); code == "" {
		t.Fatal("unknown action")
	}
	m.rows[0].State = "running"
	if _, code := m.apply(&pb.ServiceAction{Id: "b", Action: "start"}); code != "" {
		t.Fatal(code)
	}
	if _, code := m.apply(&pb.ServiceAction{Id: "b", Action: "start"}); code != "operation_pending" {
		t.Fatal(code)
	}
	deadline := time.Now().Add(3 * time.Second)
	for m.panel().Rows[1].State != "running" {
		if time.Now().After(deadline) {
			t.Fatal("command never completed")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestIndependentRoutesAndPanelWire(t *testing.T) {
	var services []string
	for _, id := range []string{"first", "second"} {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "" {
				t.Error("device token reached engine")
			}
			switch r.URL.Path {
			case "/v1/models":
				fmt.Fprintf(w, `{"data":[{"id":%q,"owned_by":"vllm","max_model_len":4096}]}`, id)
			case "/v1/chat/completions":
				fmt.Fprintf(w, `{"model":%q}`, id)
			case "/metrics":
				fmt.Fprint(w, "vllm:num_requests_running 1")
			default:
				http.NotFound(w, r)
			}
		}))
		defer upstream.Close()
		services = append(services, fmt.Sprintf(`{"id":%q,"name":%q,"isLlm":true,"endpoint":%q,"commands":{"start":"true","stop":"true","status":"true"}}`, id, id, upstream.URL))
	}
	cfg, err := parseServices([]byte(`{"version":1,"services":[`+strings.Join(services, ",")+`]}`), false)
	if err != nil {
		t.Fatal(err)
	}
	m := newServices(cfg, func() []*pb.MemoryPool { return []*pb.MemoryPool{{Kind: "ramMiB"}} })
	for i, row := range m.rows {
		row.State, row.Backend = m.probe(t.Context(), i)
	}
	guarded := dataPlaneGuard(func() []string { return []string{"local-test"} }, m)
	for _, path := range []string{"/v1/models", "/services/missing/v1/models"} {
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Authorization", "Bearer local-test")
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		if w.Code != http.StatusNotFound {
			t.Fatalf("%s: got %d, want 404", path, w.Code)
		}
	}
	for prefix, want := range map[string]string{"/services/first": "first", "/services/second": "second"} {
		for path, match := range map[string]string{"/models": want, "/v1/chat/completions": want, "/metrics": "vLLM"} {
			method := "GET"
			if path == "/v1/chat/completions" {
				method = "POST"
			}
			r := httptest.NewRequest(method, prefix+path, strings.NewReader(`{}`))
			r.Header.Set("Authorization", "Bearer local-test")
			w := httptest.NewRecorder()
			guarded.ServeHTTP(w, r)
			if w.Code != 200 || !strings.Contains(w.Body.String(), match) {
				t.Fatalf("%s: %d %s", r.URL, w.Code, w.Body.String())
			}
		}
	}
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	_, handler := controlv1connect.NewHardwareControlServiceHandler(&controlService{manual: m, role: pb.ControllerRole_CONTROLLER_ROLE_SERVICES, validator: validator})
	legacy := answerHardwareRequest(t.Context(), hardwareSurfaces{control: handler}, validator, "test", "hardware.set_service", json.RawMessage(`{"modeId":"basalt"}`))
	if legacy["ok"] != false {
		t.Fatalf("expected legacy mode to be rejected: %v", legacy)
	}
	for op, params := range map[string]string{"hardware.get_status": "{}", "hardware.set_service": `{"service":{"id":"second","action":"start"}}`} {
		reply := answerHardwareRequest(t.Context(), hardwareSurfaces{control: handler}, validator, "test", op, json.RawMessage(params))
		b, _ := json.Marshal(reply)
		if reply["ok"] != true || strings.Contains(string(b), "commands") {
			t.Fatal(string(b))
		}
	}
}

func TestManualStatus(t *testing.T) {
	for cmd, want := range map[string]string{"true": "running", "exit 3": "stopped", "echo failed; exit 3": "unknown", "exit 1": "unknown", "echo activating; exit 3": "starting"} {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		got := observeService(ctx, cmd)
		cancel()
		if got != want {
			t.Fatalf("%s: %s", cmd, got)
		}
	}
}

func TestStartTimeoutRollsBackAndStopCancelsStarting(t *testing.T) {
	prevStart, prevStop, prevRb := startTimeout, stopTimeout, rollbackTimeout
	startTimeout, stopTimeout, rollbackTimeout = 150*time.Millisecond, 2*time.Second, 2*time.Second
	t.Cleanup(func() { startTimeout, stopTimeout, rollbackTimeout = prevStart, prevStop, prevRb })

	flag := t.TempDir() + "/active"
	cfg := servicesConfig{Services: []localService{{
		ID:           "stuck",
		MemoryBudget: budget{"unifiedMiB": 4096},
		Commands: map[string]string{
			"start":  "touch " + flag,
			"stop":   "rm -f " + flag,
			"status": "if [ -f " + flag + " ]; then echo activating; exit 3; else exit 3; fi",
		},
	}}}
	free := uint32(8192)
	m := newServices(cfg, func() []*pb.MemoryPool { return []*pb.MemoryPool{{Kind: "unifiedMiB", Free: &free}} })
	m.rows[0].State = "stopped"

	if _, code := m.apply(&pb.ServiceAction{Id: "stuck", Action: "start"}); code != "" {
		t.Fatalf("start: %s", code)
	}
	deadline := time.Now().Add(3 * time.Second)
	for m.hasPending() {
		if time.Now().After(deadline) {
			t.Fatal("start rollback never finished")
		}
		time.Sleep(10 * time.Millisecond)
	}
	p := m.panel()
	if p.Rows[0].State != "stopped" || p.Rows[0].Error != "operation_timeout" || p.Pools[0].Pending != 0 {
		t.Fatalf("unexpected state after rollback: row=%+v pool=%+v", p.Rows[0], p.Pools[0])
	}

	// Starting service can be explicitly cancelled via stop before timeout.
	startTimeout = 5 * time.Second
	if _, code := m.apply(&pb.ServiceAction{Id: "stuck", Action: "start"}); code != "" {
		t.Fatalf("second start: %s", code)
	}
	if _, code := m.apply(&pb.ServiceAction{Id: "stuck", Action: "stop"}); code != "" {
		t.Fatalf("stop while starting: %s", code)
	}
	deadline = time.Now().Add(3 * time.Second)
	for m.panel().Rows[0].State != "stopped" || m.hasPending() {
		if time.Now().After(deadline) {
			t.Fatalf("cancel stop never finished: %+v", m.panel().Rows[0])
		}
		time.Sleep(10 * time.Millisecond)
	}
}
