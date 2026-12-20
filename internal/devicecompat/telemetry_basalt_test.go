package devicecompat

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestBasaltAggregateSlots(t *testing.T) {
	for _, tc := range []struct {
		live    string
		phase   Phase
		running int64
		rate    bool
	}{
		{`{"state":"idle","slots":{"total":4,"active":0},"queued":0}`, PhaseIdle, 0, false},
		{`{"state":"reading","slots":{"total":4,"active":1},"prefill_tok_s_mean":1234}`, PhasePrefill, 1, true},
		{`{"state":"generating","slots":{"total":4,"active":2}}`, PhaseUnknown, 2, false},
	} {
		var raw any
		decoder := json.NewDecoder(strings.NewReader(`{"engine":{"model":"fixture"},"live":` + tc.live + `}`))
		decoder.UseNumber()
		if err := decoder.Decode(&raw); err != nil {
			t.Fatal(err)
		}
		m := ParseStrataMetrics(raw, 1000)
		if m == nil || m.Phase != tc.phase || m.Running == nil || *m.Running != tc.running || m.Capacity == nil || *m.Capacity != 4 {
			t.Fatalf("%s: %+v", tc.live, m)
		}
		if (m.Prefill != nil) != tc.rate {
			t.Fatalf("%s: unexpected prefill %+v", tc.live, m.Prefill)
		}
	}
}
