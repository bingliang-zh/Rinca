package devicecompat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

var engineLabels = map[string]string{"basalt": "Basalt", "strata": "Strata", "tensorfold": "TensorFold", "vllm": "vLLM", "sglang": "SGLang", "llamacpp": "llama.cpp", "unknown": "Unknown"}

// One instance per configured loopback origin. Each sample is published as an
// immutable pair so a concurrent request never mixes profiles and metrics.
type Engine struct {
	port     int
	mu       sync.RWMutex
	compat   *Compat
	label    string
	metrics  Json
	at       time.Time
	sample   sync.Mutex
	identity string
	window   *MetricsWindow
	baseline *TensorFoldBaseline
	counters map[string]float64
	last     int64
}

func NewEngine(port int) *Engine { return &Engine{port: port} }
func (e *Engine) Label() string  { e.mu.RLock(); defer e.mu.RUnlock(); return e.label }
func (e *Engine) Reset()         { e.sample.Lock(); defer e.sample.Unlock(); e.reset() }
func (e *Engine) reset() {
	e.identity = ""
	e.baseline = nil
	e.counters = nil
	e.window = nil
	e.mu.Lock()
	defer e.mu.Unlock()
	e.compat = nil
	e.metrics = nil
	e.label = ""
}

var probeClient = &http.Client{Timeout: 1500 * time.Millisecond, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (e *Engine) get(ctx context.Context, path string) []byte {
	req, err := http.NewRequestWithContext(ctx, "GET", "http://127.0.0.1:"+strconv.Itoa(e.port)+path, nil)
	if err != nil {
		return nil
	}
	r, err := probeClient.Do(req)
	if err != nil {
		return nil
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return nil
	}
	const limit = 4 << 20
	b, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil || len(b) > limit {
		return nil
	}
	return b
}

func detectedProfile(backend, model string, port int) *CompatProfile {
	p := backendProfiles[backend]
	if backend == "tensorfold" {
		p = backendProfiles["tensorfold-qwen38"]
		for _, candidate := range backendProfiles {
			if candidate.Mode == ModeTensorFold && candidate.ContextLengths[model] > 0 {
				p = candidate
				break
			}
		}
	}
	if p == nil {
		p = &CompatProfile{ID: backend, Title: engineLabels[backend], Endpoints: map[EndpointPath][]string{EndpointChatCompletions: {}}}
	}
	copy := *p
	copy.UpstreamPort = port
	return &copy
}

// Discover refreshes readiness and the provider independently of the Hub's
// polling cycle. Never infer the engine from the model name or an arbitrary owner.
func (e *Engine) Discover(ctx context.Context) bool {
	e.sample.Lock()
	defer e.sample.Unlock()
	var health, models, metrics []byte
	var wg sync.WaitGroup
	for path, dest := range map[string]*[]byte{"/health": &health, "/v1/models": &models, "/metrics": &metrics} {
		wg.Go(func() { *dest = e.get(ctx, path) })
	}
	wg.Wait()
	var h struct {
		Service, Backend string
		Loading          bool
		OK               *bool `json:"ok"`
		Context          int   `json:"context_length"`
	}
	var catalog struct {
		Data []struct {
			ID    string
			Owner string `json:"owned_by"`
		} `json:"data"`
	}
	_ = json.Unmarshal(health, &h)
	if json.Unmarshal(models, &catalog) != nil || len(catalog.Data) == 0 || strings.TrimSpace(catalog.Data[0].ID) == "" || h.Loading || (h.OK != nil && !*h.OK) {
		e.reset()
		return false
	}
	hints := []string{h.Service, h.Backend}
	for _, row := range catalog.Data {
		hints = append(hints, row.Owner)
	}
	backend := "unknown"
	for _, v := range hints {
		if key := strings.ToLower(v); engineLabels[key] != "" && key != "unknown" {
			backend = key
			break
		}
	}
	model := catalog.Data[0].ID
	key := backend + ":" + model
	if e.identity != key {
		e.baseline = nil
		e.counters = nil
		e.window = NewMetricsWindow()
		e.identity = key
	}
	now := time.Now()
	wall := now.UnixMilli()
	var m *InferenceMeasurement
	switch backend {
	case "strata", "basalt":
		var raw any
		decoder := json.NewDecoder(bytes.NewReader(metrics))
		decoder.UseNumber()
		if decoder.Decode(&raw) == nil {
			m = ParseStrataMetrics(raw, wall)
		}
	case "tensorfold":
		var raw any
		decoder := json.NewDecoder(bytes.NewReader(health))
		decoder.UseNumber()
		_ = decoder.Decode(&raw)
		m, e.baseline = ParseTensorFoldMetrics(string(metrics), raw, wall, e.baseline)
	case "vllm", "sglang", "llamacpp":
		m = e.prometheus(backend, string(metrics), wall)
		if backend == "llamacpp" {
			llamaSlots(e.get(ctx, "/slots"), m)
		}
	}
	if m == nil {
		m = &InferenceMeasurement{Phase: PhaseUnknown}
	}
	m.Backend = backend
	profile := detectedProfile(backend, model, e.port)
	if h.Context > 0 && backend == "tensorfold" {
		profile.ContextLengths = map[string]int{model: h.Context}
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	e.label = engineLabels[backend]
	e.compat = &Compat{upstreamHost: "127.0.0.1", active: profile}
	e.at = now
	e.metrics = buildTelemetryResult(m, e.label, e.window, wall, wall)
	return true
}

func (e *Engine) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	e.mu.RLock()
	c, metrics, at := e.compat, e.metrics, e.at
	e.mu.RUnlock()
	if c == nil || time.Since(at) > 15*time.Second {
		writeJSON(w, 503, Json{"error": "engine_not_ready"})
		return
	}
	if strings.Contains(r.URL.Path, "?") {
		http.NotFound(w, r)
		return
	}
	if r.URL.Path == "/metrics" {
		writeJSON(w, 200, metrics)
		return
	}
	// Use the existing inference allowlist and bearer stripping, never the
	// internal profile switch on the single-engine handler.
	c.handle(w, r)
}
