package devicecompat

import (
	"encoding/json"
	"testing"
)

func TestGaugeParsesSchedulerGauges(t *testing.T) {
	text := "# HELP tensorfold:requests_running Requests in prefill or decode.\n" +
		"# TYPE tensorfold:requests_running gauge\n" +
		"tensorfold:requests_running 0\n" +
		"tensorfold:requests_waiting 0\n"
	health := map[string]any{
		"streams":          map[string]any{"max": any(json.Number("4"))},
		"requests_running": any(json.Number("7")),
	}
	m, _ := ParseTensorFoldMetrics(text, health, 1000, nil)
	if m == nil { t.Fatal("nil measurement") }
	if m.Running == nil || *m.Running != 0 { t.Fatalf("running=%v, want 0", m.Running) }
	if m.RunningBasis != BasisScheduler { t.Fatalf("basis=%v, want scheduler", m.RunningBasis) }
	if m.Queued == nil || *m.Queued != 0 { t.Fatalf("queued=%v, want 0", m.Queued) }
	if m.Capacity == nil || *m.Capacity != 4 { t.Fatalf("capacity=%v, want 4", m.Capacity) }
}
