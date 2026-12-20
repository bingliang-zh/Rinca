package devicecompat

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	telemetryv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/telemetry/v1"
	"google.golang.org/protobuf/encoding/protojson"
)

// The /metrics document the Go compat serves must parse as the shared
// proto/hub/telemetry/v1/inference_metrics.proto contract. This is the Go
// half of the cross-implementation gate; the TypeScript half lives in
// server/tests/telemetryContract.test.ts.
func TestTensorFoldMetricsMatchTelemetryContract(t *testing.T) {
	text := strings.Join([]string{
		"# HELP tensorfold:requests_running Requests in prefill or decode.",
		"# TYPE tensorfold:requests_running gauge",
		"tensorfold:requests_running 0",
		"# TYPE tensorfold:requests_waiting gauge",
		"tensorfold:requests_waiting 0",
		"tensorfold:prompt_tokens_total 24829503",
		"tensorfold:generation_tokens_total 26703",
	}, "\n")
	health := func(completion, prompt, cached, prefillSeconds string) map[string]any {
		return map[string]any{
			"backend": "tensorfold", "context_length": json.Number("1048576"),
			"streams": map[string]any{"max": json.Number("4"), "decoding": json.Number("0"), "prefilling": json.Number("0")},
			"requests_running": json.Number("0"), "prompt_tokens_total": json.Number(prompt),
			"completion_tokens_total": json.Number(completion), "cached_tokens_total": json.Number(cached),
			"prefill_seconds_total": json.Number(prefillSeconds),
		}
	}
	at := time.Date(2026, 12, 14, 11, 10, 38, 423_000_000, time.UTC).UnixMilli()

	// The sampler ticks every second: the first sample establishes the counter
	// baseline (no rates yet), the second carries them.
	first, baseline := ParseTensorFoldMetrics(text, health("26703", "24829503", "1200", "30"), at, nil)
	if first == nil {
		t.Fatal("first sample parsed nil")
	}
	window := NewMetricsWindow()
	buildSample := func(m *InferenceMeasurement, baseline *TensorFoldBaseline) Json {
		progressed := health("26753", "24829603", "1230", "30.5")
		measurement, updated := ParseTensorFoldMetrics(text, progressed, at+1000, baseline)
		if measurement == nil {
			t.Fatal("second sample parsed nil")
		}
		_ = updated
		_ = m
		return buildTelemetryResult(measurement, "TensorFold", window, at+1000, at+1000)
	}
	result := buildSample(first, baseline)

	// protojson rejects explicit null scalars; on this wire null means the
	// same thing as an absent optional field, so strip them first.
	stripped := map[string]any{}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(encoded, &stripped); err != nil {
		t.Fatal(err)
	}
	stripNulls(stripped)
	clean, err := json.Marshal(stripped)
	if err != nil {
		t.Fatal(err)
	}
	var message telemetryv1.InferenceMetrics
	if err := (protojson.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(clean, &message); err != nil {
		t.Fatalf("served document does not satisfy the contract: %v", err)
	}
	if message.GetVersion() != 1 {
		t.Fatalf("version %d", message.GetVersion())
	}
	if message.GetBackend() != "tensorfold" {
		t.Fatalf("backend %q", message.GetBackend())
	}
	if message.GetPhase() != "idle" {
		t.Fatalf("phase %q", message.GetPhase())
	}
	// The gauge() regression served health-inflight here instead of the
	// scheduler gauges.
	if message.GetRunning() != 0 || message.GetRunningBasis() != "scheduler" {
		t.Fatalf("running %v basis %q, want 0 scheduler",
			message.GetRunning(), message.GetRunningBasis())
	}
	if message.GetQueued() != 0 {
		t.Fatalf("queued %d", message.GetQueued())
	}
	if message.GetCapacity() != 4 {
		t.Fatalf("capacity %d", message.GetCapacity())
	}
	if got := message.GetDecode().GetBasis(); got != "health-counter-window" || message.GetDecode().GetTokensPerSecond() <= 0 {
		t.Fatalf("decode %+v", message.GetDecode())
	}
	if got := message.GetPrefill().GetBasis(); got != "completed-window-uncached" || message.GetPrefill().GetTokensPerSecond() <= 0 {
		t.Fatalf("prefill %+v", message.GetPrefill())
	}
}

func stripNulls(value map[string]any) {
	for key, item := range value {
		if item == nil {
			delete(value, key)
			continue
		}
		if nested, ok := item.(map[string]any); ok {
			stripNulls(nested)
		}
	}
}
