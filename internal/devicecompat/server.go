// The HTTP surface: hub-facing routes on :8000 and the control-module-only
// profile switch. The openapi document and the /models advertisement are
// generated, never read from disk.
package devicecompat

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

type EndpointTiers = map[EndpointPath][]string

// effortProperties renders the effort schema fragment for one endpoint path.
func effortProperties(path EndpointPath, tiers []string) Json {
	enumValues := make([]any, 0, len(tiers))
	for _, tier := range tiers {
		enumValues = append(enumValues, tier)
	}
	enum := Json{"type": "string", "enum": enumValues}
	switch path {
	case EndpointResponses:
		return Json{"reasoning": Json{"type": "object", "properties": Json{"effort": enum}}}
	case EndpointChatCompletions:
		return Json{"reasoning_effort": enum}
	default:
		return Json{"output_config": Json{"type": "object", "properties": Json{"effort": enum}}}
	}
}

// BuildOpenApiDocument generates the document the hub probes.
func BuildOpenApiDocument(profile *CompatProfile) Json {
	paths := Json{}
	for _, path := range endpointPaths {
		tiers, ok := profile.Endpoints[path]
		if !ok {
			continue
		}
		// An empty declaration means "served, effort not controllable": omit
		// the property instead of declaring an enum the engine would ignore.
		properties := Json{"model": Json{"type": "string"}}
		if len(tiers) > 0 {
			for key, value := range effortProperties(path, tiers) {
				properties[key] = value
			}
		}
		paths["/v1"+string(path)] = Json{"post": Json{
			"required":  true,
			"responses": Json{"200": Json{"description": "Completion response"}},
			"requestBody": Json{"required": true, "content": Json{"application/json": Json{
				"schema": Json{"type": "object", "properties": properties},
			}}},
		}}
	}
	return Json{"openapi": "3.0.0", "info": Json{"title": profile.Title, "version": "1.0.0"}, "paths": paths}
}

// PatchModelsPayload adds the metadata the hub requires, then applies id
// rewrites.
//
// Model facts come from the running provider wherever it describes itself:
// the context window is the row's meta.n_ctx (Basalt) or max_model_len
// (vLLM-shaped engines), and image input follows the row's input_modalities
// when present. The profile's static tables are only the fallback for rows
// the engine does not self-describe, so a new pack or alias is a fact the
// engine owns, not one this layer compiles.
func PatchModelsPayload(profile *CompatProfile, payload Json) (Json, error) {
	rows, _ := payload["data"].([]any)
	served := profile.servedEndpoints()
	data := make([]any, 0, len(rows))
	for _, raw := range rows {
		row, ok := isObject(raw)
		if !ok {
			return nil, fmt.Errorf("models row is not an object")
		}
		clone := deepCopy(row).(Json)
		upstreamID, _ := clone["id"].(string)
		advertisedID := upstreamID
		if rewritten, ok := profile.ModelIDRewrites[upstreamID]; ok {
			advertisedID = rewritten
		}
		meta, _ := isObject(clone["meta"])
		// The provider's own self-description wins: Basalt reports the effective
		// runtime context in the model entry, and vLLM-shaped engines report
		// max_model_len. The profile value is a fallback (and an upper bound
		// when both exist) for engines that do not self-describe.
		context := 0
		if declared, ok := profile.ContextLengths[advertisedID]; ok {
			context = declared
		} else if declared, ok = profile.ContextLengths[upstreamID]; ok {
			context = declared
		}
		if reported := positiveCount(meta["n_ctx"]); reported != nil {
			if context == 0 || *reported < int64(context) {
				context = int(*reported)
			}
		}
		if reported := positiveCount(clone["max_model_len"]); reported != nil {
			if context == 0 || *reported < int64(context) {
				context = int(*reported)
			}
		}
		if context <= 0 {
			return nil, fmt.Errorf("no context length for model %q: neither the profile nor the engine row declares one", advertisedID)
		}
		images, imagesDeclared := profile.ImageInputModelIDs[advertisedID]
		if !imagesDeclared {
			images, imagesDeclared = profile.ImageInputModelIDs[upstreamID]
		}
		if modalities, ok := clone["input_modalities"].([]any); ok {
			// The row's own modalities are authoritative when it carries them.
			images = false
			for _, modality := range modalities {
				if m, _ := modality.(string); m == "image" {
					images = true
					break
				}
			}
		} else if !imagesDeclared {
			return nil, fmt.Errorf("no image-input fact for model %q: neither the profile nor the engine row declares one", advertisedID)
		}
		clone["id"] = advertisedID
		clone["max_model_len"] = json.Number(itoa(context))
		modalities := []any{"text"}
		if images {
			modalities = append(modalities, "image")
		}
		clone["input_modalities"] = modalities
		capabilities, _ := isObject(clone["capabilities"])
		if capabilities == nil {
			capabilities = Json{}
		}
		byEndpoint := Json{}
		for _, path := range served {
			byEndpoint[string(path)] = images
		}
		capabilities["supports"] = Json{"input_images": images, "input_images_by_endpoint": byEndpoint}
		clone["capabilities"] = capabilities
		data = append(data, clone)
	}
	clone := deepCopy(payload).(Json)
	clone["data"] = data
	return clone, nil
}

// AdaptMessagesRequest consumes the standard Messages request. An endpoint
// whose profile declares no reasoning tiers keeps its engine's own default, so
// the standard off value is dropped instead of reaching an engine that cannot
// consume it. Any other thinking value the engine does support, such as a
// budget, passes through.
func AdaptMessagesRequest(profile *CompatProfile, request Json) Json {
	tiers, served := profile.Endpoints[EndpointMessages]
	if served && len(tiers) > 0 {
		return request
	}
	thinking, ok := isObject(request["thinking"])
	if !ok {
		return request
	}
	if thinking["type"] != "disabled" {
		return request
	}
	body := deepCopy(request).(Json)
	delete(body, "thinking")
	return body
}

// AdaptResponsesRequest applies the mode contract: Strata implements Codex
// dialects natively; TensorFold receives adapted Responses.
func AdaptResponsesRequest(profile *CompatProfile, request Json, map_ *DialectMap) (Json, error) {
	body, err := dropHostedSearch(request)
	if err != nil {
		return nil, err
	}
	if include, ok := body["include"].([]any); ok {
		var kept []any
		for _, value := range include {
			if text, ok := value.(string); ok && text == "reasoning.encrypted_content" {
				continue
			}
			kept = append(kept, value)
		}
		if len(kept) > 0 {
			body["include"] = kept
		} else {
			delete(body, "include")
		}
	}
	switch profile.Mode {
	case ModeStrata:
		return body, nil
	case ModeTensorFold:
		return AdaptFunctionOnlyResponses(body, map_)
	default:
		return body, nil
	}
}

var hopByHop = map[string]bool{
	"connection": true, "content-length": true, "keep-alive": true,
	"transfer-encoding": true, "upgrade": true,
}

func clientHeaders(header http.Header) map[string]string {
	headers := map[string]string{}
	for name, values := range header {
		lower := strings.ToLower(name)
		// The Hub's bearer terminates at hub-engine-daemon, not at the engine.
		if lower == "authorization" || hopByHop[lower] || len(values) == 0 {
			continue
		}
		headers[lower] = strings.Join(values, ", ")
	}
	return headers
}

var upstreamClient = &http.Client{} // no global timeout: inference streams

type upstreamResponse struct {
	statusCode int
	header     http.Header
	body       []byte
	stream     io.ReadCloser
}

func forward(ctx context.Context, host string, port int, options struct {
	method    string
	path      string
	headers   map[string]string
	body      []byte
	timeoutMs int64
	maxBytes  int64
}) (*upstreamResponse, error) {
	if options.timeoutMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(options.timeoutMs)*time.Millisecond)
		defer cancel()
	}
	request, err := http.NewRequestWithContext(ctx, options.method, fmt.Sprintf("http://%s:%d%s", host, port, options.path), nil)
	if err != nil {
		return nil, err
	}
	for name, value := range options.headers {
		request.Header.Set(name, value)
	}
	if len(options.body) > 0 {
		request.Body = io.NopCloser(bytes.NewReader(options.body))
		request.ContentLength = int64(len(options.body))
	}
	response, err := upstreamClient.Do(request)
	if err != nil {
		return nil, err
	}
	contentType := response.Header.Get("content-type")
	if response.StatusCode == http.StatusOK && strings.Contains(contentType, "text/event-stream") {
		return &upstreamResponse{statusCode: response.StatusCode, header: response.Header, stream: response.Body}, nil
	}
	defer response.Body.Close()
	var body []byte
	if options.maxBytes > 0 {
		body, err = io.ReadAll(io.LimitReader(response.Body, options.maxBytes+1))
		if err == nil && int64(len(body)) > options.maxBytes {
			err = fmt.Errorf("upstream_too_large")
		}
	} else {
		body, err = io.ReadAll(response.Body)
	}
	if err != nil {
		return nil, err
	}
	return &upstreamResponse{statusCode: response.StatusCode, header: response.Header, body: body}, nil
}

// TelemetrySampler owns one background telemetry stream, independent of callers.
type TelemetrySampler struct {
	mu         sync.Mutex
	host       string
	port       int
	mode       Mode
	backend    string
	generation uint64
	window     *MetricsWindow
	baseline   *TensorFoldBaseline
	result     Json
	sampledAt  int64
	working    bool
	stop       chan struct{}
}

func NewTelemetrySampler(host string, port int, mode Mode, backend string) *TelemetrySampler {
	return &TelemetrySampler{host: host, port: port, mode: mode, backend: backend, window: NewMetricsWindow(), stop: make(chan struct{})}
}

// Configure retargets the sampler; the next sample reads the new engine.
func (t *TelemetrySampler) Configure(port int, mode Mode, backend string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.port, t.mode, t.backend = port, mode, backend
	t.generation++
	t.result = nil
	t.baseline = nil
	t.window = NewMetricsWindow()
}

func (t *TelemetrySampler) Start() {
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-t.stop:
				return
			case <-ticker.C:
				t.sample()
			}
		}
	}()
}

func (t *TelemetrySampler) Stop() { close(t.stop) }

func (t *TelemetrySampler) snapshot() Json {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.result != nil && time.Now().UnixMilli()-t.sampledAt <= 3000 {
		return t.result
	}
	return nil
}

func (t *TelemetrySampler) sample() {
	t.mu.Lock()
	if t.working {
		t.mu.Unlock()
		return
	}
	t.working = true
	port, mode, backend, generation := t.port, t.mode, t.backend, t.generation
	t.mu.Unlock()
	defer func() { t.mu.Lock(); t.working = false; t.mu.Unlock() }()

	ctx := context.Background()
	read := func(path string) (*upstreamResponse, error) {
		return forward(ctx, t.host, port, struct {
			method    string
			path      string
			headers   map[string]string
			body      []byte
			timeoutMs int64
			maxBytes  int64
		}{method: http.MethodGet, path: path, headers: map[string]string{}, timeoutMs: 2500, maxBytes: 1024 * 1024})
	}
	metrics, err := read("/metrics")
	if err != nil {
		t.failSample(generation)
		return
	}
	var health *upstreamResponse
	if mode == ModeTensorFold {
		health, _ = read("/health")
	}
	if metrics.statusCode != http.StatusOK || len(metrics.body) > 1024*1024 {
		t.failSample(generation)
		return
	}
	wall := time.Now().UnixMilli()
	mono := time.Now().UnixMilli()
	var measurement *InferenceMeasurement
	if mode == ModeStrata {
		var parsed any
		decoder := json.NewDecoder(bytes.NewReader(metrics.body))
		decoder.UseNumber()
		if decoder.Decode(&parsed) != nil {
			t.failSample(generation)
			return
		}
		measurement = ParseStrataMetrics(parsed, wall)
	} else {
		var raw any
		if health != nil && health.statusCode == http.StatusOK && len(health.body) <= 1024*1024 {
			decoder := json.NewDecoder(bytes.NewReader(health.body))
			decoder.UseNumber()
			_ = decoder.Decode(&raw)
		}
		t.mu.Lock()
		if t.generation != generation {
			t.mu.Unlock()
			return
		}
		measurement, t.baseline = ParseTensorFoldMetrics(string(metrics.body), raw, wall, t.baseline)
		t.mu.Unlock()
	}
	if measurement == nil {
		t.failSample(generation)
		return
	}
	label := "Strata"
	if strings.HasPrefix(backend, "basalt") {
		measurement.Backend, label = "basalt", "Basalt"
	} else if mode == ModeTensorFold {
		label = "TensorFold"
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generation != generation {
		return
	}
	t.result = buildTelemetryResult(measurement, label, t.window, wall, mono)
	t.sampledAt = mono
}

// buildTelemetryResult shapes one /metrics document. The exact keys and value
// forms are the wire contract shared with the Hub; they are checked against
// proto/hub/telemetry/v1/inference_metrics.proto by
// TestTensorFoldMetricsMatchTelemetryContract.
func buildTelemetryResult(measurement *InferenceMeasurement, label string, window *MetricsWindow, wall, mono int64) Json {
	var runningBasis any
	if measurement.RunningBasis != "" {
		runningBasis = measurement.RunningBasis
	}
	return Json{
		"version": json.Number("1"), "backend": measurement.Backend, "backend_label": label,
		"sampled_at": time.UnixMilli(wall).UTC().Format("2006-01-02T15:04:05.000Z07:00"),
		"phase":      string(measurement.Phase), "running": nullableNumber(measurement.Running),
		"running_basis": runningBasis, "queued": nullableNumber(measurement.Queued),
		"capacity": nullableNumber(measurement.Capacity),
		"decode":   window.Update(RateDecode, measurement.Decode, mono, wall),
		"prefill":  window.Update(RatePrefill, measurement.Prefill, mono, wall),
	}
}

func (t *TelemetrySampler) failSample(generation uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.generation != generation {
		return
	}
	t.result = nil
	t.baseline = nil
}

func nullableNumber(value *int64) any {
	if value == nil {
		return nil
	}
	return json.Number(itoa(int(*value)))
}

// Handler serves the public hub traffic and the internal profile switch.
func (c *Compat) Handler() http.Handler {
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/internal/profile" {
			c.handleSetProfile(writer, request)
			return
		}
		c.handle(writer, request)
	})
}

// handleSetProfile is called by the control module on the loopback only.
func (c *Compat) handleSetProfile(writer http.ResponseWriter, request *http.Request) {
	if request.Method != http.MethodPost {
		http.Error(writer, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if remote := request.RemoteAddr; !isLoopback(remote) {
		http.Error(writer, "forbidden", http.StatusForbidden)
		return
	}
	var payload struct {
		Profile string `json:"profile"`
	}
	decoder := json.NewDecoder(request.Body)
	decoder.UseNumber()
	if decoder.Decode(&payload) != nil || payload.Profile == "" {
		http.Error(writer, "invalid body", http.StatusBadRequest)
		return
	}
	if err := c.SetProfile(payload.Profile); err != nil {
		http.Error(writer, err.Error(), http.StatusBadRequest)
		return
	}
	writer.Header().Set("content-type", "application/json")
	_ = json.NewEncoder(writer).Encode(Json{"ok": true, "profile": payload.Profile})
}

func isLoopback(address string) bool {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return false
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// handle is the big switch: one case per public route, both /x and /v1/x.
func (c *Compat) handle(writer http.ResponseWriter, request *http.Request) {
	profile := c.Profile()
	if profile == nil {
		writeJSON(writer, http.StatusServiceUnavailable, Json{"error": Json{"message": "no engine profile is active", "type": "upstream_error"}})
		return
	}
	method := request.Method
	path := strings.SplitN(request.URL.Path, "?", 2)[0]

	switch path {
	case "/openapi.json":
		writeJSON(writer, http.StatusOK, BuildOpenApiDocument(profile))
		return
	case "/health":
		upstream, err := forward(request.Context(), c.upstreamHost, profile.UpstreamPort, struct {
			method    string
			path      string
			headers   map[string]string
			body      []byte
			timeoutMs int64
			maxBytes  int64
		}{method: http.MethodGet, path: "/health", timeoutMs: 2500})
		if err != nil {
			writeJSON(writer, http.StatusServiceUnavailable, Json{"ok": false, "error": "upstream_unavailable"})
			return
		}
		writer.Header().Set("content-type", headerOr(upstream.header, "content-type", "application/json"))
		writer.WriteHeader(upstream.statusCode)
		_, _ = writer.Write(upstream.body)
		return
	case "/metrics":
		if snapshot := c.telemetry.snapshot(); snapshot != nil {
			writeJSON(writer, http.StatusOK, snapshot)
		} else {
			writeJSON(writer, http.StatusServiceUnavailable, Json{"error": "metrics_unavailable"})
		}
		return
	case "/models", "/v1/models":
		upstream, err := forward(request.Context(), c.upstreamHost, profile.UpstreamPort, struct {
			method    string
			path      string
			headers   map[string]string
			body      []byte
			timeoutMs int64
			maxBytes  int64
		}{method: method, path: "/v1/models", headers: clientHeaders(request.Header), timeoutMs: 30_000})
		if err != nil {
			writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": "compat_upstream_error", "type": "upstream_error"}})
			return
		}
		if upstream.statusCode != http.StatusOK {
			writer.Header().Set("content-type", headerOr(upstream.header, "content-type", "application/json"))
			writer.WriteHeader(upstream.statusCode)
			_, _ = writer.Write(upstream.body)
			return
		}
		var payload Json
		decoder := json.NewDecoder(bytes.NewReader(upstream.body))
		decoder.UseNumber()
		if decoder.Decode(&payload) != nil {
			writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": "invalid models payload", "type": "upstream_error"}})
			return
		}
		patched, err := PatchModelsPayload(profile, payload)
		if err != nil {
			writeJSON(writer, http.StatusInternalServerError, Json{"error": Json{"message": err.Error(), "type": "upstream_error"}})
			return
		}
		writeJSON(writer, http.StatusOK, patched)
		return
	}

	suffix := path
	if strings.HasPrefix(path, "/v1/") {
		suffix = path[len("/v1"):]
	}
	var endpoint EndpointPath
	found := false
	for _, candidate := range endpointPaths {
		if candidate == EndpointPath(suffix) {
			endpoint, found = candidate, true
			break
		}
	}
	_, served := profile.Endpoints[endpoint]
	if !found || !served || method != http.MethodPost {
		writeJSON(writer, http.StatusNotFound, Json{"error": Json{
			"message": fmt.Sprintf("unsupported route %s %s", method, path), "type": "invalid_request_error"}})
		return
	}

	body, err := io.ReadAll(request.Body)
	if err != nil {
		writeJSON(writer, http.StatusBadRequest, Json{"error": Json{"message": "unreadable body", "type": "invalid_request_error"}})
		return
	}
	map_ := newDialectMap()
	// Only Responses carries the Codex tool dialect and only Messages carries
	// a reasoning field the engine may not consume; Chat Completions forwards
	// as is.
	if len(body) > 0 && (endpoint == EndpointResponses || endpoint == EndpointMessages) {
		var parsed Json
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.UseNumber()
		if decoder.Decode(&parsed) != nil {
			writeJSON(writer, http.StatusBadRequest, Json{"error": Json{"message": "invalid JSON body", "type": "invalid_request_error"}})
			return
		}
		var adapted Json
		if endpoint == EndpointResponses {
			adapted, err = AdaptResponsesRequest(profile, parsed, map_)
		} else {
			adapted = AdaptMessagesRequest(profile, parsed)
		}
		if err != nil {
			writeToolError(writer, err)
			return
		}
		body, _ = Encode(adapted)
	}

	headers := clientHeaders(request.Header)
	for name, value := range profile.RequestHeaders[endpoint] {
		headers[strings.ToLower(name)] = value
	}
	upstream, err := forward(request.Context(), c.upstreamHost, profile.UpstreamPort, struct {
		method    string
		path      string
		headers   map[string]string
		body      []byte
		timeoutMs int64
		maxBytes  int64
	}{method: method, path: "/v1" + string(endpoint), headers: headers, body: body})
	if err != nil {
		writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": "compat_upstream_error", "type": "upstream_error"}})
		return
	}

	if upstream.stream != nil {
		defer upstream.stream.Close()
		writer.Header().Set("content-type", "text/event-stream")
		writer.Header().Set("cache-control", "no-store")
		writer.WriteHeader(upstream.statusCode)
		flusher, _ := writer.(http.Flusher)
		// Rewrite complete events only: bytes move on as soon as a
		// terminator lands.
		emit := func(block string) {
			var eventName string
			var dataLines []string
			for _, line := range strings.Split(block, "\n") {
				line = strings.TrimRight(line, "\r")
				if strings.HasPrefix(line, "event:") {
					eventName = strings.TrimSpace(line[len("event:"):])
				} else if strings.HasPrefix(line, "data:") {
					dataLines = append(dataLines, strings.TrimPrefix(line[len("data:"):], " "))
				}
			}
			if len(dataLines) == 0 {
				_, _ = fmt.Fprintf(writer, "%s\n\n", block)
				return
			}
			events, err := AdaptSseEvent(eventName, strings.Join(dataLines, "\n"), map_)
			if err != nil {
				return
			}
			for _, pair := range events {
				if pair[0] != "" {
					_, _ = fmt.Fprintf(writer, "event: %s\ndata: %s\n\n", pair[0], pair[1])
				} else {
					_, _ = fmt.Fprintf(writer, "data: %s\n\n", pair[1])
				}
			}
		}
		buffered := ""
		chunk := make([]byte, 32*1024)
		for {
			n, readErr := upstream.stream.Read(chunk)
			buffered += string(chunk[:n])
			for {
				block, rest, found := splitSseBlock(buffered)
				if !found {
					break
				}
				buffered = rest
				if strings.TrimSpace(block) != "" {
					emit(block)
				}
			}
			if readErr != nil {
				break
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if strings.TrimSpace(buffered) != "" {
			emit(strings.TrimRight(buffered, "\r\n"))
		}
		return
	}

	payload := upstream.body
	if upstream.statusCode == http.StatusOK && endpoint == EndpointResponses && len(payload) > 0 {
		var parsed Json
		decoder := json.NewDecoder(bytes.NewReader(payload))
		decoder.UseNumber()
		if decoder.Decode(&parsed) != nil {
			writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": "invalid responses payload", "type": "upstream_error"}})
			return
		}
		adapted, err := AdaptResponsesResult(parsed, map_)
		if err != nil {
			writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": err.Error(), "type": "upstream_error"}})
			return
		}
		payload, _ = Encode(adapted)
	}
	writer.Header().Set("content-type", headerOr(upstream.header, "content-type", "application/json"))
	writer.WriteHeader(upstream.statusCode)
	_, _ = writer.Write(payload)
}

func writeToolError(writer http.ResponseWriter, err error) {
	if _, ok := err.(*ToolRequestError); ok {
		writeJSON(writer, http.StatusBadRequest, Json{"error": Json{"message": err.Error(), "type": "invalid_request_error"}})
		return
	}
	writeJSON(writer, http.StatusBadGateway, Json{"error": Json{"message": err.Error(), "type": "upstream_error"}})
}

func writeJSON(writer http.ResponseWriter, status int, payload any) {
	encoded, _ := Encode(payload)
	writer.Header().Set("content-type", "application/json")
	writer.WriteHeader(status)
	_, _ = writer.Write(encoded)
}

func headerOr(header http.Header, name, fallback string) string {
	if value := header.Get(name); value != "" {
		return value
	}
	return fallback
}

// splitSseBlock splits off one complete SSE event block, which ends at the
// first blank line, written as either \n\n or \r\n\r\n.
func splitSseBlock(pending string) (block, rest string, found bool) {
	a := strings.Index(pending, "\n\n")
	b := strings.Index(pending, "\r\n\r\n")
	switch {
	case a == -1 && b == -1:
		return "", pending, false
	case b == -1 || (a != -1 && a+2 <= b+4):
		return pending[:a], pending[a+2:], true
	default:
		return pending[:b], pending[b+4:], true
	}
}
