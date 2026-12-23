package devicecompat

import (
	"encoding/json"
	"strconv"
	"strings"
)

// vLLM v1/metrics/loggers.py; SGLang observability/metrics_collector.py;
// llama.cpp tools/server/server-task.cpp. Refuse ambiguous series rather
// than counting replicas twice or splicing two differently labelled counters.
func (e *Engine) prometheus(backend, text string, now int64) *InferenceMeasurement {
	prefix := backend + ":"
	values := map[string]float64{}
	keys := map[string]string{}
	for line := range strings.SplitSeq(text, "\n") {
		if !strings.HasPrefix(line, prefix) {
			continue
		}
		match := prometheusLine.FindStringSubmatch(line)
		if match == nil {
			continue
		}
		name := strings.TrimPrefix(match[1], prefix)
		v, err := strconv.ParseFloat(match[3], 64)
		if _, seen := keys[name]; seen || err != nil || !isFinite(v) || v < 0 {
			keys[name] = ""
			delete(values, name)
			continue
		}
		keys[name] = name + match[2]
		values[name] = v
	}
	gauge := func(k string) *int64 {
		v, ok := values[k]
		if !ok || v > 2147483647 || float64(int64(v)) != v {
			return nil
		}
		n := int64(v)
		return &n
	}
	rate := func(k string) *InferenceRate {
		if v, ok := values[k]; ok {
			return &InferenceRate{Value: v, Basis: BasisSlidingWindow, MeasuredAt: now}
		}
		return nil
	}
	next := map[string]float64{}
	delta := func(k string) *InferenceRate {
		value, ok := values[k]
		if !ok {
			return nil
		}
		key := keys[k]
		next[key] = value
		previous, known := e.counters[key]
		dt := now - e.last
		if !known || dt <= 0 || dt > 15000 || value <= previous {
			return nil
		}
		return &InferenceRate{Value: (value - previous) * 1000 / float64(dt), Basis: BasisHealthCounterWindow, MeasuredAt: now}
	}
	m := &InferenceMeasurement{Phase: PhaseUnknown}
	switch backend {
	case "vllm":
		m.Running = gauge("num_requests_running")
		m.Queued = gauge("num_requests_waiting")
		m.Decode = delta("generation_tokens_total")
		m.Prefill = delta("prompt_tokens_total")
	case "sglang":
		m.Running = gauge("num_running_reqs")
		m.Queued = gauge("num_queue_reqs")
		m.Decode = rate("gen_throughput")
		d := delta("generation_tokens_total")
		if m.Decode == nil {
			m.Decode = d
		}
		m.Prefill = delta("prompt_tokens_total")
	case "llamacpp":
		m.Running = gauge("requests_processing")
		m.Queued = gauge("requests_deferred")
		m.Prefill = rate("prompt_tokens_seconds")
		if m.Prefill != nil {
			m.Prefill.Basis = BasisEnginePrefillMean
		}
		m.Decode = rate("predicted_tokens_seconds")
	}
	e.counters = next
	e.last = now
	if m.Running != nil {
		m.RunningBasis = BasisScheduler
		prefilling := m.Prefill != nil && m.Prefill.Value > 0
		decoding := m.Decode != nil && m.Decode.Value > 0
		if *m.Running == 0 {
			m.Phase = PhaseIdle
		} else if prefilling || decoding {
			m.Phase = phaseOf(prefilling, decoding)
		}
	}
	return m
}

func llamaSlots(raw []byte, m *InferenceMeasurement) {
	var slots []struct {
		Active *bool `json:"is_processing"`
	}
	if json.Unmarshal(raw, &slots) != nil || len(slots) == 0 {
		return
	}
	var active int64
	for _, s := range slots {
		if s.Active == nil {
			return
		}
		if *s.Active {
			active++
		}
	}
	n := int64(len(slots))
	m.Capacity = &n
	if m.Running == nil {
		m.Running = &active
		m.RunningBasis = BasisOccupiedSlots
		if active == 0 {
			m.Phase = PhaseIdle
		}
	}
}
