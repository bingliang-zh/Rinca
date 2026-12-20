package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"buf.build/go/protovalidate"
	connect "connectrpc.com/connect"
	monitorv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/hardwaremonitor"
)

func newTestAgent(t *testing.T) *agent {
	t.Helper()
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatalf("protovalidate: %v", err)
	}
	return &agent{
		collector: hardwaremonitor.NewCollector(hardwaremonitor.Config{
			MemoryArchitecture: monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_HOST_ONLY,
		}),
		validator: validator,
		token:     func() string { return "token-value" },
	}
}

// The connect surface must carry the contract data the Hub stores and charts.
// The collector is fixed so any difference belongs to the encoding layer.
func TestConnectServesTheContract(t *testing.T) {
	fixture := &monitorv1.Snapshot{
		Version: 1, SampledAt: 1_700_000_000_000,
		Host: &monitorv1.HostMetrics{BootId: "boot-1"},
		Cpu:  &monitorv1.CpuMetrics{LogicalCores: 8},
		Memory: &monitorv1.MemoryMetrics{
			Architecture: monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_HOST_ONLY,
			UsedBytes:    ptr(1000.0), TotalBytes: ptr(2000.0),
		},
	}
	probe := newTestAgent(t)
	probe.collector = fixedSource{fixture}
	server := httptest.NewServer(probe.routes())
	defer server.Close()

	request, _ := http.NewRequest(http.MethodPost,
		server.URL+"/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot",
		strings.NewReader(`{}`))
	request.Header.Set("Authorization", "Bearer token-value")
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("connect request: %v", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("connect status = %d body %s", response.StatusCode, mustReadAll(t, response))
	}
	var envelope struct {
		Snapshot struct {
			Version   float64 `json:"version"`
			SampledAt float64 `json:"sampledAt"`
			Memory    struct {
				Architecture string  `json:"architecture"`
				UsedBytes    float64 `json:"usedBytes"`
			} `json:"memory"`
		} `json:"snapshot"`
	}
	if err := json.NewDecoder(response.Body).Decode(&envelope); err != nil {
		t.Fatalf("connect decode: %v", err)
	}
	if envelope.Snapshot.Version != 1 || envelope.Snapshot.SampledAt != 1_700_000_000_000 {
		t.Fatalf("connect snapshot = %v", envelope.Snapshot)
	}
	if envelope.Snapshot.Memory.Architecture != "MEMORY_ARCHITECTURE_HOST_ONLY" {
		t.Errorf("connect enum = %v, want the contract enum name", envelope.Snapshot.Memory)
	}
	if envelope.Snapshot.Memory.UsedBytes != 1000 {
		t.Errorf("connect usedBytes = %v, want 1000", envelope.Snapshot.Memory.UsedBytes)
	}
}

func mustReadAll(t *testing.T, response *http.Response) string {
	t.Helper()
	var builder strings.Builder
	buffer := make([]byte, 512)
	for {
		count, err := response.Body.Read(buffer)
		builder.Write(buffer[:count])
		if err != nil {
			break
		}
	}
	return builder.String()
}

// fixedSource returns one message so encoding differences stay visible.
type fixedSource struct{ message *monitorv1.Snapshot }

func (f fixedSource) Message() *monitorv1.Snapshot { return f.message }

func ptr(value float64) *float64 { return &value }

func TestRoutesRequireTheToken(t *testing.T) {
	scheduler := newTestAgent(t).routes()
	request := httptest.NewRequest(http.MethodPost,
		"/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot", nil)
	recorder := httptest.NewRecorder()
	scheduler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Errorf("connect route without a token = %d, want 401", recorder.Code)
	}
	recorder = httptest.NewRecorder()
	scheduler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/nope", nil))
	if recorder.Code == http.StatusOK {
		t.Error("unknown route returned 200")
	}
}

// A collector that produces a contract violation must fail closed instead of
// serving a snapshot the Hub would reject with an opaque error.
func TestContractViolationFailsClosed(t *testing.T) {
	a := newTestAgent(t)
	a.collector = brokenCollector{}
	response, err := a.GetSnapshot(context.Background(), connect.NewRequest(&monitorv1.GetSnapshotRequest{}))
	if err == nil {
		t.Fatalf("expected a contract violation, got %v", response)
	}
	if !strings.Contains(err.Error(), "contract") {
		t.Errorf("error = %v, want it to name the contract", err)
	}
}

// brokenCollector emits a snapshot that breaks a required contract rule.
type brokenCollector struct{}

func (brokenCollector) Message() *monitorv1.Snapshot {
	return &monitorv1.Snapshot{Version: 1, SampledAt: 1}
}
