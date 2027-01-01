package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"buf.build/go/protovalidate"
	controlpb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	monitorpb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1"
	monitorv1connect "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1/monitorv1connect"
	"github.com/coder/websocket"
)

func ptrDial(value float64) *float64 { return &value }

type fixedSource struct{ message *monitorpb.Snapshot }

func (f fixedSource) Message() *monitorpb.Snapshot { return f.message }

func fixedMonitorHandler(t *testing.T) http.Handler {
	t.Helper()
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	service := &monitorService{
		collector: fixedSource{&monitorpb.Snapshot{
			Version: 1, SampledAt: float64(time.Now().UnixMilli()),
			Host: &monitorpb.HostMetrics{BootId: "boot-dial"},
			Cpu:  &monitorpb.CpuMetrics{LogicalCores: 4},
			Memory: &monitorpb.MemoryMetrics{
				Architecture: monitorpb.MemoryArchitecture_MEMORY_ARCHITECTURE_HOST_ONLY,
				UsedBytes:    ptrDial(1000.0), TotalBytes: ptrDial(2000.0),
			},
		}},
		validator: validator,
	}
	_, handler := monitorv1connect.NewHardwareMonitorServiceHandler(service)
	return handler
}

// hub simulates the Hub device surface: transport discovery plus a
// WebSocket connection that issues hardware frames at the daemon.
func hub(t *testing.T, token string, requests []string, retired bool, after ...func(context.Context, *websocket.Conn)) *httptest.Server {
	t.Helper()
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorized := r.Header.Get("Authorization") == "Bearer "+token
		switch r.URL.Path {
		case "/api/fleet/device/transports":
			if !authorized {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"protocol_version": 1, "transports": []string{"websocket"}})
		case "/api/fleet/device/connect":
			if retired || !authorized {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			defer conn.Close(websocket.StatusNormalClosure, "hub bye")
			ctx := r.Context()
			readUntil := func(want func(raw []byte) bool) ([]byte, error) {
				for {
					_, raw, err := conn.Read(ctx)
					if err != nil {
						return nil, err
					}
					if want(raw) {
						return raw, nil
					}
				}
			}
			if raw, err := readUntil(func(raw []byte) bool { return strings.Contains(string(raw), "engine.capabilities") }); err != nil {
				t.Errorf("daemon announcement frame missing: %v", err)
				return
			} else if !strings.Contains(string(raw), `"monitor":true`) || !strings.Contains(string(raw), `"control":false`) {
				t.Errorf("daemon capabilities = %s", raw)
			}
			for i, op := range requests {
				id := fmt.Sprintf("req-%d", i)
				body, _ := json.Marshal(map[string]any{"v": 1, "type": "request", "id": id, "op": op, "params": map[string]any{}})
				if err := conn.Write(ctx, websocket.MessageText, body); err != nil {
					return
				}
				raw, err := readUntil(func(raw []byte) bool { return strings.Contains(string(raw), `"id":"`+id+`"`) })
				if err != nil {
					return
				}
				var frame struct {
					ID     string `json:"id"`
					OK     bool   `json:"ok"`
					Result struct {
						Snapshot struct {
							Version float64 `json:"version"`
						} `json:"snapshot"`
					} `json:"result"`
					Error struct {
						Code string `json:"code"`
					} `json:"error"`
				}
				if json.Unmarshal(raw, &frame) != nil || frame.ID != id {
					t.Errorf("daemon response frame = %s", raw)
					return
				}
				switch op {
				case "hardware.get_snapshot":
					if !frame.OK || frame.Result.Snapshot.Version != 1 {
						t.Errorf("snapshot frame = %s", raw)
					}
				case "hardware.get_status":
					if frame.OK || frame.Error.Code != "surface_unavailable" {
						t.Errorf("control frame = %s, want surface_unavailable", raw)
					}
				default:
					if frame.OK || frame.Error.Code != "unsupported_op" {
						t.Errorf("bogus frame = %s, want unsupported_op", raw)
					}
				}
			}
			for _, check := range after {
				check(ctx, conn)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	return server
}

func TestDialAnswersHubHardwareRequestsOnTheDeviceConnection(t *testing.T) {
	const token = "0123456789012345678901234567890123456789abc"
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "enrollment.json")
	if err := os.WriteFile(stateFile, []byte(`{"device_token":"`+token+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	config := filepath.Join(dir, "services.json")
	live := newServiceRuntime(config, false, nil, nil, controlpb.ControllerRole_CONTROLLER_ROLE_REBECCA, validator)
	go live.watch(ctx)
	hub := hub(t, token, []string{"hardware.get_snapshot", "hardware.get_status", "hardware.bogus_op"}, false,
		func(_ context.Context, conn *websocket.Conn) {
			if err := writePrivate(config, []byte(`{"version":1,"services":[{"id":"engine","name":"Engine","isLlm":true,"endpoint":"http://127.0.0.1:8081","commands":{"start":"exit 1","stop":"exit 1","status":"exit 3"}}]}`)); err != nil {
				t.Error(err)
				return
			}
			_, raw, err := conn.Read(ctx)
			if err != nil || !strings.Contains(string(raw), `"control":true`) || !strings.Contains(string(raw), `"op":"engine.capabilities"`) || !strings.Contains(string(raw), `"id":"engine"`) {
				t.Errorf("no hot reload announcement on original socket: %s (%v)", raw, err)
			}
		})
	defer hub.Close()
	surfaces := hardwareSurfaces{monitor: fixedMonitorHandler(t), live: live}
	done := make(chan error, 1)
	go func() {
		// One session suffices: the Hub ends it by closing, after which the
		// loop would back off; the test cancels instead of looping forever.
		done <- runDialSession(ctx, hub.URL, stateFile, surfaces, validator, nil)
	}()
	select {
	case err := <-done:
		// The hub closed the connection after serving every request; that is
		// the expected end of a session. t.Errorf failures above report gaps.
		if err != nil && !strings.Contains(err.Error(), "read from") {
			t.Fatalf("dial session = %v", err)
		}
	case <-time.After(8 * time.Second):
		t.Fatal("dial session never served the hub requests")
	}
}

func TestEngineRespondsToPingDuringSlowSnapshot(t *testing.T) {
	const token = "0123456789012345678901234567890123456789abc"
	file := filepath.Join(t.TempDir(), "enrollment.json")
	if err := os.WriteFile(file, []byte(`{"device_token":"`+token+`"}`), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	monitor := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		select {
		case <-release:
		case <-ctx.Done():
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	})
	result := make(chan error, 1)
	srv := hub(t, token, nil, false, func(_ context.Context, conn *websocket.Conn) {
		defer close(release)
		go func() {
			for {
				if _, _, err := conn.Read(ctx); err != nil {
					return
				}
			}
		}()
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"v":1,"type":"request","id":"slow","op":"hardware.get_snapshot"}`)); err != nil {
			result <- err
			return
		}
		select {
		case <-entered:
		case <-ctx.Done():
			result <- ctx.Err()
			return
		}
		probe, stop := context.WithTimeout(ctx, 500*time.Millisecond)
		defer stop()
		result <- conn.Ping(probe)
	})
	defer srv.Close()
	go runDialSession(ctx, srv.URL, file, hardwareSurfaces{monitor: monitor}, nil, nil)
	select {
	case err := <-result:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
}

func TestDialStopsOnAuthoritativeUnauthorization(t *testing.T) {
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "enrollment.json")
	if err := os.WriteFile(stateFile, []byte(`{"device_token":"0123456789012345678901234567890123456789abc"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	hub := hub(t, "other-token", nil, true)
	defer hub.Close()
	err = runDialSession(context.Background(), hub.URL, stateFile, hardwareSurfaces{}, validator, nil)
	if err == nil || !strings.Contains(err.Error(), "enroll again") {
		t.Fatalf("runDialSession = %v, want credential retirement", err)
	}
	if _, statErr := os.Stat(stateFile); statErr != nil {
		t.Fatal("a session-level 401 must not silently delete state")
	}
	// The supervised loop retires the stored credential on the authoritative
	// 401 and stops dialing (spec 63).
	err = dialHub(context.Background(), hub.URL, stateFile, hardwareSurfaces{}, validator, nil)
	if err == nil || !strings.Contains(err.Error(), "enroll again") {
		t.Fatalf("dialHub = %v", err)
	}
	if _, statErr := os.Stat(stateFile); !os.IsNotExist(statErr) {
		t.Fatal("an authoritative 401 must clear the stored device credential locally")
	}
}

func TestDialRequiresAStoredDeviceToken(t *testing.T) {
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	err = runDialSession(context.Background(), "http://127.0.0.1:1", filepath.Join(t.TempDir(), "missing.json"), hardwareSurfaces{}, validator, nil)
	if err == nil || !strings.Contains(err.Error(), "no enrollment state") {
		t.Fatalf("runDialSession = %v", err)
	}
}

// A refused switch answers as an aborted Connect error whose message is the
// business code (operation_pending). The frame plane must relay both halves:
// the Hub restores the 409 semantics from code+message; the code alone would
// collapse every refusal into a generic unavailable.
func TestFrameErrorCarriesConnectDetail(t *testing.T) {
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	frame := answerHardwareRequest(context.Background(), hardwareSurfaces{
		control: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"aborted","message":"operation_pending"}`))
		}),
	}, validator, "id-1", "hardware.set_service", json.RawMessage(`{"modeId":"dsv41"}`))
	body, _ := json.Marshal(frame)
	if !strings.Contains(string(body), `"code":"aborted"`) || !strings.Contains(string(body), `"message":"operation_pending"`) {
		t.Fatalf("error frame = %s, want aborted/operation_pending", body)
	}
	// An unsafe device message never rides the frame.
	leak := answerHardwareRequest(context.Background(), hardwareSurfaces{
		control: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"code":"aborted","message":"user token hunter2 expired"}`))
		}),
	}, validator, "id-2", "hardware.set_service", json.RawMessage(`{"modeId":"dsv41"}`))
	body, _ = json.Marshal(leak)
	if strings.Contains(string(body), "hunter2") || !strings.Contains(string(body), `"code":"aborted"`) {
		t.Fatalf("leaky error frame = %s", body)
	}
}

// TestDialRoutesDialAddressTrafficThroughThePairingNode pins the steady-state
// rule of spec 63: once the enrollment state carries a dial address, every
// device-surface request (transports discovery and the connect handshake)
// goes through the pairing's own node transport, and a node that has not
// joined yet makes the session fail retryably — never a downgrade to the
// plain network.
func TestDialRoutesDialAddressTrafficThroughThePairingNode(t *testing.T) {
	const token = "0123456789012345678901234567890123456789abc"
	dir := t.TempDir()
	stateFile := filepath.Join(dir, "enrollment.json")
	if err := os.WriteFile(stateFile, []byte(`{"device_token":"`+token+`","dial_url":"http://100.64.9.9:443"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatal(err)
	}
	// The route stands for the pairing node: only the dial address is
	// reachable through it; the bootstrap URL would be a downgrade.
	tunnel := hub(t, token, []string{"hardware.get_snapshot"}, false)
	defer tunnel.Close()
	routed := 0
	route := func(ctx context.Context, network, address string) (net.Conn, error) {
		routed++
		if want := "100.64.9.9:443"; address != want {
			t.Errorf("node routed %s, want %s", address, want)
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", tunnel.Listener.Addr().String())
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- runDialSession(ctx, "https://hub.example.test", stateFile, hardwareSurfaces{monitor: fixedMonitorHandler(t)}, validator, route)
	}()
	select {
	case err := <-done:
		if err != nil && !strings.Contains(err.Error(), "read from") {
			t.Fatalf("routed dial session = %v", err)
		}
	case <-time.After(6 * time.Second):
		t.Fatal("routed dial session never reached the hub through the node")
	}
	if routed == 0 {
		t.Fatal("device-surface requests never used the pairing node")
	}
	// A node that has not joined yet: the session fails with the node error
	// instead of silently trying the plain network.
	unjoined := func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("the pairing has no joined node yet")
	}
	err = runDialSession(context.Background(), "https://hub.example.test", stateFile, hardwareSurfaces{}, validator, unjoined)
	if err == nil || !strings.Contains(err.Error(), "no joined node") {
		t.Fatalf("unjoined route must fail retryably, got %v", err)
	}
}
