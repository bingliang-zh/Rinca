package devicecompat

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestModelsReturnsCatalogWithoutForwardingHubCredential(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected upstream path or credential: %s, auth present=%t", r.URL.Path, r.Header.Get("Authorization") != "")
		}
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"id":"qwen3.8-flash-next-nvfp4-gptq"}]}`))
	}))
	defer engine.Close()
	upstreamHost, portString, err := net.SplitHostPort(strings.TrimPrefix(engine.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	upstreamPort, err := strconv.Atoi(portString)
	if err != nil {
		t.Fatal(err)
	}
	compat, err := New(HostRebecca, upstreamHost)
	if err != nil {
		t.Fatal(err)
	}
	profile := *compat.profiles["strata"]
	profile.UpstreamPort = upstreamPort
	compat.active = &profile

	request := httptest.NewRequest(http.MethodGet, "/models", nil)
	request.Header.Set("Authorization", "Bearer fixture-data-token")
	response := httptest.NewRecorder()
	compat.Handler().ServeHTTP(response, request)
	if response.Code != 200 || !strings.Contains(response.Body.String(), `"id":"qwen3.8-flash-next"`) {
		t.Fatalf("models response = %d %s", response.Code, response.Body.String())
	}
}

func TestFirstProfileStartsBackgroundInferenceTelemetry(t *testing.T) {
	polled := make(chan struct{}, 1)
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/metrics" {
			t.Errorf("unexpected upstream request %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"engine":{},"live":{"state":"idle","running":0,"queue_size":0}}`))
		select {
		case polled <- struct{}{}:
		default:
		}
	}))
	defer engine.Close()
	host, port, err := net.SplitHostPort(strings.TrimPrefix(engine.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	upstreamPort, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	compat, err := New(HostRebecca, host)
	if err != nil {
		t.Fatal(err)
	}
	compat.profiles["strata"].UpstreamPort = upstreamPort
	if err := compat.SetProfile("strata"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(compat.telemetry.Stop)

	select {
	case <-polled:
	case <-time.After(4 * time.Second):
		t.Fatal("first profile never triggered a background sample")
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		response := httptest.NewRecorder()
		compat.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/metrics", nil))
		if response.Code == http.StatusOK && strings.Contains(response.Body.String(), `"backend":"strata"`) {
			var metrics map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &metrics); err != nil {
				t.Fatal(err)
			}
			for _, kind := range []string{"prefill", "decode"} {
				rate := metrics[kind].(map[string]any)
				basis, present := rate["basis"]
				if !present || basis != nil || rate["tokens_per_second"] != nil {
					t.Fatalf("idle %s rate must use the shared null wire format: %v", kind, rate)
				}
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("background sample never became available at /metrics")
}

func TestBasaltSamplerReportsActualBackend(t *testing.T) {
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"engine":{},"live":{"state":"idle","slots":{"active":0,"total":4}}}`))
	}))
	defer engine.Close()
	host, port, err := net.SplitHostPort(strings.TrimPrefix(engine.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	s := NewTelemetrySampler(host, n, ModeStrata, "basalt")
	s.sample()
	if got := s.snapshot(); got == nil || got["backend"] != "basalt" || got["backend_label"] != "Basalt" {
		t.Fatalf("unexpected basalt metrics: %v", got)
	}
	s.Configure(n, ModeStrata, "strata")
	s.sample()
	if got := s.snapshot(); got == nil || got["backend"] != "strata" || got["backend_label"] != "Strata" {
		t.Fatalf("unexpected strata metrics: %v", got)
	}
}

func TestProfileSwitchDropsOldInFlightTelemetry(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	engine := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		_, _ = w.Write([]byte(`{"engine":{},"live":{"state":"idle"}}`))
	}))
	defer engine.Close()
	host, port, err := net.SplitHostPort(strings.TrimPrefix(engine.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	upstreamPort, err := strconv.Atoi(port)
	if err != nil {
		t.Fatal(err)
	}
	sampler := NewTelemetrySampler(host, upstreamPort, ModeStrata, "strata")
	done := make(chan struct{})
	go func() { sampler.sample(); close(done) }()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		close(release)
		t.Fatal("old engine was not sampled")
	}
	sampler.Configure(upstreamPort, ModeTensorFold, "tensorfold")
	close(release)
	<-done
	if sampler.snapshot() != nil {
		t.Fatal("old engine's sample leaked into new profile")
	}
}
