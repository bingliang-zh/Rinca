// Internal engine-specific telemetry belongs only to compat.
//
// The TypeScript original is deploy/engine-compat/telemetry.ts; the two must
// agree field for field.
package devicecompat

import (
	"encoding/json"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const freshnessMs = 15_000

type RateBasis string

const (
	BasisSlidingWindow           RateBasis = "sliding-window"
	BasisActiveSlotMean          RateBasis = "active-slot-mean"
	BasisEnginePrefillMean       RateBasis = "engine-prefill-mean"
	BasisHealthCounterWindow     RateBasis = "health-counter-window"
	BasisCompletedWindowUncached RateBasis = "completed-window-uncached"
	BasisCompletedRequest        RateBasis = "completed-request"
)

type InferenceRate struct {
	Value      float64   `json:"value"`
	Basis      RateBasis `json:"basis"`
	MeasuredAt int64     `json:"measured_at_unix_ms"`
}

type Phase string

const (
	PhaseIdle     Phase = "idle"
	PhaseUnloaded Phase = "unloaded"
	PhasePrefill  Phase = "prefilling"
	PhaseDecoding Phase = "decoding"
	PhaseMixed    Phase = "mixed"
	PhaseUnknown  Phase = "unknown"
)

type RunningBasis string

const (
	BasisEngine         RunningBasis = "engine"
	BasisOccupiedSlots  RunningBasis = "occupied-slots"
	BasisSoloState      RunningBasis = "solo-state"
	BasisScheduler      RunningBasis = "scheduler"
	BasisHealthInflight RunningBasis = "health-inflight"
)

type InferenceMeasurement struct {
	Backend       string         `json:"backend"`
	Models        []string       `json:"models"`
	ContextLength *int64         `json:"context_length"`
	Phase         Phase          `json:"phase"`
	Running       *int64         `json:"running"`
	RunningBasis  RunningBasis   `json:"running_basis"`
	Queued        *int64         `json:"queued"`
	Capacity      *int64         `json:"capacity"`
	Decode        *InferenceRate `json:"decode"`
	Prefill       *InferenceRate `json:"prefill"`
}

type ObjectValue = map[string]any

func asObject(value any) ObjectValue {
	if object, ok := value.(map[string]any); ok {
		return object
	}
	return nil
}

func number(value any) *float64 {
	number, ok := value.(json.Number)
	if !ok {
		if text, isText := value.(string); isText {
			parsed, err := strconv.ParseFloat(text, 64)
			if err != nil {
				return nil
			}
			return &parsed
		}
		return nil
	}
	parsed, err := strconv.ParseFloat(number.String(), 64)
	if err != nil {
		return nil
	}
	return &parsed
}

func numberValue(value any) *float64 {
	parsed := number(value)
	if parsed == nil || *parsed < 0 || !isFinite(*parsed) {
		return nil
	}
	return parsed
}

func isFinite(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0)
}

func count(value any) *int64 {
	parsed := number(value)
	if parsed == nil {
		return nil
	}
	asInt := int64(*parsed)
	if float64(asInt) != *parsed || asInt < 0 {
		return nil
	}
	return &asInt
}

func positiveCount(value any) *int64 {
	parsed := count(value)
	if parsed == nil || *parsed <= 0 {
		return nil
	}
	return parsed
}

func hasOwn(object ObjectValue, key string) bool {
	if object == nil {
		return false
	}
	_, ok := object[key]
	return ok
}

func modelName(value any) []string {
	text, ok := value.(string)
	if !ok {
		return nil
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" || len(trimmed) > 256 {
		return nil
	}
	for _, r := range trimmed {
		if r <= 0x1f {
			return nil
		}
	}
	return []string{trimmed}
}

func rateFrom(value any, basis RateBasis, at int64) *InferenceRate {
	parsed := number(value)
	if parsed == nil {
		return nil
	}
	return &InferenceRate{Value: *parsed, Basis: basis, MeasuredAt: at}
}

func phaseOf(prefilling, decoding bool) Phase {
	switch {
	case prefilling && decoding:
		return PhaseMixed
	case prefilling:
		return PhasePrefill
	case decoding:
		return PhaseDecoding
	default:
		return PhaseIdle
	}
}

func completedStrataRates(requests any, sampledAt int64) (decode, prefill *InferenceRate) {
	rows, ok := requests.([]any)
	if !ok {
		return nil, nil
	}
	for _, value := range rows {
		if len(rows) > 16 {
			break
		}
		item := asObject(value)
		if item == nil {
			continue
		}
		time := number(item["time"])
		duration := number(item["duration_s"])
		if time == nil || duration == nil {
			continue
		}
		measuredAt := int64((*time + *duration) * 1000)
		if measuredAt > sampledAt+10_000 || sampledAt-measuredAt > 5*60_000 {
			continue
		}
		promptMs := number(item["prompt_ms"])
		promptRead := number(item["prompt_read"])
		promptTotal := number(item["prompt_tokens"])
		reused := number(item["reused"])
		var uncachedPrompt *float64
		if promptRead != nil {
			uncachedPrompt = promptRead
		} else if promptTotal != nil {
			reusedValue := 0.0
			if reused != nil {
				reusedValue = *reused
			}
			uncached := *promptTotal - reusedValue
			if uncached < 0 {
				uncached = 0
			}
			uncachedPrompt = &uncached
		}
		var prefillRate *InferenceRate
		if promptMs != nil && *promptMs > 0 && uncachedPrompt != nil && *uncachedPrompt > 0 {
			prefillRate = rateFrom(*uncachedPrompt*1000 / *promptMs, BasisCompletedRequest, measuredAt)
		}
		decodeRate := rateFrom(item["decode_tok_s"], BasisCompletedRequest, measuredAt)
		if prefillRate != nil || decodeRate != nil {
			return decodeRate, prefillRate
		}
	}
	return nil, nil
}

// ParseStrataMetrics whitelists live and recent completed-request fields;
// request content is never read.
func ParseStrataMetrics(raw any, at int64) *InferenceMeasurement {
	data := asObject(raw)
	var engine, live ObjectValue
	if data != nil {
		engine = asObject(data["engine"])
		live = asObject(data["live"])
	}
	if engine == nil || live == nil {
		return nil
	}
	state, _ := live["state"].(string)
	if state != "idle" && state != "unloaded" && state != "reading" && state != "generating" {
		return nil
	}
	hasSlots := hasOwn(live, "slots")
	hasBatch := hasSlots || hasOwn(live, "parallel") || hasOwn(live, "replicas")
	var slots []ObjectValue
	if rawSlots, ok := live["slots"].([]any); ok {
		for _, rawSlot := range rawSlots {
			slots = append(slots, asObject(rawSlot))
		}
	} else {
		slots = nil
	}
	validSlots := slots != nil
	if validSlots {
		for _, slot := range slots {
			if slot == nil {
				validSlots = false
				break
			}
			slotState, _ := slot["state"].(string)
			if slotState != "idle" && slotState != "reading" && slotState != "decoding" {
				validSlots = false
				break
			}
		}
	}
	var reading, decoding []ObjectValue
	if validSlots {
		for _, slot := range slots {
			slotState, _ := slot["state"].(string)
			if slotState == "reading" {
				reading = append(reading, slot)
			}
			if slotState == "decoding" {
				decoding = append(decoding, slot)
			}
		}
	}
	// Basalt exports aggregate slot counts instead of per-slot rows. They
	// identify running/capacity but cannot resolve simultaneous mixed phases.
	aggregate := asObject(live["slots"])
	aggregateActive, aggregateTotal := count(aggregate["active"]), positiveCount(aggregate["total"])
	aggregateValid := aggregateActive != nil && aggregateTotal != nil && *aggregateActive <= *aggregateTotal && !hasOwn(live, "replicas")
	outside := count(live["outside_slots"])
	solo := !hasBatch
	unloaded := state == "unloaded"
	prefillActive := !unloaded && (len(reading) > 0 || state == "reading")
	decodeActive := !unloaded && (len(decoding) > 0 || state == "generating")
	running := count(live["running"])
	runningBasis := RunningBasis("")
	if running == nil && aggregateValid {
		running = aggregateActive
	}
	if running != nil {
		runningBasis = BasisEngine
	}
	if running == nil && validSlots && (!hasOwn(live, "outside_slots") || (outside != nil && *outside == 0)) {
		occupied := int64(len(reading) + len(decoding))
		running = &occupied
		runningBasis = BasisOccupiedSlots
	} else if running == nil && solo {
		active := int64(0)
		if prefillActive || decodeActive {
			active = 1
		}
		running = &active
		runningBasis = BasisSoloState
	}
	supportedShape := solo || (validSlots && !hasOwn(live, "replicas")) || (aggregateValid && *aggregateActive <= 1)
	recentDecode, recentPrefill := completedStrataRates(data["requests"], at)
	var decode *InferenceRate
	if supportedShape && decodeActive {
		if state == "generating" {
			decode = rateFrom(live["tok_s"], BasisSlidingWindow, at)
		}
		if decode == nil && len(decoding) > 0 && (!hasOwn(live, "outside_slots") || (outside != nil && *outside == 0)) {
			sum := 0.0
			allKnown := true
			for _, slot := range decoding {
				value := number(slot["tok_s"])
				if value == nil {
					allKnown = false
					break
				}
				sum += *value
			}
			if allKnown {
				decode = rateFrom(sum, BasisActiveSlotMean, at)
			}
		}
	}
	promptRead := number(live["prompt_read"])
	promptTotal := number(live["prompt_total"])
	outsideReading := outside != nil && *outside > 0 && promptRead != nil && *promptRead > 0 &&
		promptTotal != nil && *promptTotal > *promptRead
	var prefill *InferenceRate
	if supportedShape && prefillActive && state == "reading" && (solo || len(reading) > 0 || outsideReading || aggregateValid && *aggregateActive == 1) {
		prefill = rateFrom(live["prefill_tok_s_mean"], BasisEnginePrefillMean, at)
	}
	if decode == nil {
		decode = recentDecode
	}
	if prefill == nil {
		prefill = recentPrefill
	}
	phase := PhaseUnknown
	if unloaded {
		phase = PhaseUnloaded
	} else if supportedShape {
		phase = phaseOf(prefillActive, decodeActive)
	}
	capacity := positiveCount(live["parallel"])
	if capacity == nil && aggregateValid {
		capacity = aggregateTotal
	}
	return &InferenceMeasurement{
		Backend: "strata", Models: modelName(engine["model"]), ContextLength: positiveCount(engine["max_context"]),
		Phase: phase, Running: running, RunningBasis: runningBasis, Queued: count(live["queued"]),
		Capacity: capacity, Decode: decode, Prefill: prefill,
	}
}

func soloCapacity() *int64 {
	one := int64(1)
	return &one
}

type TensorFoldBaseline struct {
	At               int64
	Completion       *float64
	CompletionSource string // "", "health", "combined"
	Prompt           *float64
	Cached           *float64
	PrefillSeconds   *float64
}

var prometheusLine = regexp.MustCompile(`^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^\n]*\})?\s+(\S+)(?:\s+\S+)?\s*$`)

// gauge rejects ambiguous repeated or labeled readings; do not sum scheduler
// aliases.
func gauge(text string, names []string) *int64 {
	for _, name := range names {
		var values []int64
		ambiguous := false
		for _, line := range strings.Split(text, "\n") {
			match := prometheusLine.FindStringSubmatch(line)
			if match == nil || match[1] != name {
				continue
			}
			parsed, err := strconv.ParseFloat(match[3], 64)
			if match[2] != "" || err != nil || !isFinite(parsed) || !isSafeInteger(parsed) {
				ambiguous = true
				continue
			}
			values = append(values, int64(parsed))
		}
		if ambiguous || len(values) > 1 {
			return nil
		}
		if len(values) == 1 {
			result := values[0]
			return &result
		}
	}
	return nil
}

func isSafeInteger(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) &&
		value <= 9007199254740991 && value >= -9007199254740991
}

// metricValue reads one unlabelled Prometheus scalar; ambiguous or non-finite
// readings stay unknown.
func metricValue(text string, names []string) *float64 {
	for _, name := range names {
		var values []float64
		for _, line := range strings.Split(text, "\n") {
			if strings.HasPrefix(line, name+" ") {
				parsed, err := strconv.ParseFloat(strings.TrimSpace(line[len(name)+1:]), 64)
				if err == nil {
					values = append(values, parsed)
				}
			}
		}
		if len(values) == 1 && isFinite(values[0]) && values[0] >= 0 {
			return &values[0]
		}
		if len(values) > 1 {
			return nil
		}
	}
	return nil
}

func orMetric(health *float64, text string, names []string) *float64 {
	if health != nil {
		return health
	}
	return metricValue(text, names)
}

// ParseTensorFoldMetrics combines the Prometheus text with the health object.
func ParseTensorFoldMetrics(text string, raw any, at int64, previous *TensorFoldBaseline) (*InferenceMeasurement, *TensorFoldBaseline) {
	if !regexp.MustCompile(`(?m)^tensorfold:`).MatchString(text) {
		return nil, nil
	}
	h := asObject(raw)
	if h == nil {
		h = ObjectValue{}
	}
	streams := asObject(h["streams"])
	decoding := count(streams["decoding"])
	prefilling := count(streams["prefilling"])
	running := gauge(text, []string{"tensorfold:requests_running", "tensorfold:num_requests_running"})
	healthCompletion := number(h["completion_tokens_total"])
	completed := metricValue(text, []string{"tensorfold:generation_tokens_total"})
	live := metricValue(text, []string{"tensorfold:generation_tokens_running"})
	// Native TensorFold reports completed tokens and tokens in active streams
	// separately. Together they form the live cumulative token count.
	var completion *float64
	completionSource := ""
	if healthCompletion != nil {
		completion = healthCompletion
		completionSource = "health"
	} else if completed != nil && live != nil {
		combined := *completed + *live
		completion = &combined
		completionSource = "combined"
	}
	baseline := &TensorFoldBaseline{
		At: at, Completion: completion, CompletionSource: completionSource,
		Prompt:         orMetric(number(h["prompt_tokens_total"]), text, []string{"tensorfold:prompt_tokens_total"}),
		Cached:         orMetric(number(h["cached_tokens_total"]), text, []string{"tensorfold:prompt_tokens_cached_total", "tensorfold:cached_tokens_total"}),
		PrefillSeconds: orMetric(number(h["prefill_seconds_total"]), text, []string{"tensorfold:request_prefill_seconds_sum", "tensorfold:prefill_seconds_total"}),
	}
	validWindow := previous != nil && at > previous.At && at-previous.At <= freshnessMs
	if validWindow {
		for _, pair := range [][2]*float64{
			{baseline.Completion, previous.Completion}, {baseline.Prompt, previous.Prompt},
			{baseline.Cached, previous.Cached}, {baseline.PrefillSeconds, previous.PrefillSeconds},
		} {
			if pair[0] != nil && pair[1] != nil && *pair[0] < *pair[1] {
				validWindow = false
				break
			}
		}
	}
	var decode, prefill *InferenceRate
	if validWindow {
		if baseline.Completion != nil && previous.Completion != nil && baseline.CompletionSource == previous.CompletionSource {
			basis := BasisSlidingWindow
			if baseline.CompletionSource == "health" {
				basis = BasisHealthCounterWindow
			}
			perSecond := (*baseline.Completion - *previous.Completion) / (float64(at-previous.At) / 1000)
			decode = &InferenceRate{Value: perSecond, Basis: basis, MeasuredAt: at}
		}
		if baseline.Prompt != nil && previous.Prompt != nil && baseline.Cached != nil && previous.Cached != nil &&
			baseline.PrefillSeconds != nil && previous.PrefillSeconds != nil {
			tokens := (*baseline.Prompt - *previous.Prompt) - (*baseline.Cached - *previous.Cached)
			seconds := *baseline.PrefillSeconds - *previous.PrefillSeconds
			if tokens >= 0 && seconds > 0 {
				prefill = &InferenceRate{Value: tokens / seconds, Basis: BasisCompletedWindowUncached, MeasuredAt: at}
			}
		}
	}
	phase := PhaseUnknown
	prefillCount := int64(0)
	if prefilling != nil {
		prefillCount = *prefilling
	}
	decodeCount := int64(0)
	if decoding != nil {
		decodeCount = *decoding
	}
	if prefilling != nil && decoding != nil {
		phase = phaseOf(prefillCount > 0, decodeCount > 0)
	} else if prefillCount > 0 || decodeCount > 0 {
		phase = phaseOf(prefillCount > 0, decodeCount > 0)
	}
	runningBasis := RunningBasis("")
	if running != nil {
		runningBasis = BasisScheduler
	} else if count(h["requests_running"]) != nil {
		runningBasis = BasisHealthInflight
	}
	return &InferenceMeasurement{
		Backend: "tensorfold", Models: nil, ContextLength: positiveCount(h["context_length"]),
		Phase: phase, Running: running, RunningBasis: runningBasis,
		Queued:   gauge(text, []string{"tensorfold:requests_waiting", "tensorfold:num_requests_waiting"}),
		Capacity: positiveCount(streams["max"]), Decode: decode, Prefill: prefill,
	}, baseline
}

type RateKind string

const (
	RateDecode  RateKind = "decode"
	RatePrefill RateKind = "prefill"
)

type rateSample struct {
	at    int64
	value float64
}

// MetricsWindow bounds one rate's samples to the trailing 60 seconds.
type MetricsWindow struct {
	samples map[RateKind][]rateSample
	bases   map[RateKind]RateBasis
	last    map[RateKind]*InferenceRate
}

func NewMetricsWindow() *MetricsWindow {
	return &MetricsWindow{
		samples: map[RateKind][]rateSample{RateDecode: {}, RatePrefill: {}},
		bases:   map[RateKind]RateBasis{RateDecode: "", RatePrefill: ""},
		last:    map[RateKind]*InferenceRate{RateDecode: nil, RatePrefill: nil},
	}
}

type WindowSnapshot struct {
	TokensPerSecond *float64   `json:"tokens_per_second"`
	Peak60Seconds   *float64   `json:"peak_60_seconds"`
	Basis           *RateBasis `json:"basis"`
	MeasuredAt      *string    `json:"measured_at"`
}

func (w *MetricsWindow) Update(kind RateKind, reading *InferenceRate, now, wall int64) WindowSnapshot {
	var kept []rateSample
	for _, sample := range w.samples[kind] {
		if now-sample.at <= 60_000 && sample.at <= now {
			kept = append(kept, sample)
		}
	}
	samples := kept
	previous := w.last[kind]
	valid := reading != nil && reading.Basis != "" && isFinite(reading.Value) && reading.Value >= 0 &&
		reading.MeasuredAt >= 0 && reading.MeasuredAt <= wall &&
		(previous == nil || reading.MeasuredAt >= previous.MeasuredAt)
	if valid {
		if reading.Basis != w.bases[kind] {
			samples = nil
			w.bases[kind] = reading.Basis
		}
		copied := *reading
		w.last[kind] = &copied
		age := wall - reading.MeasuredAt
		if age <= 60_000 {
			samples = append(samples, rateSample{at: now - age, value: reading.Value})
		}
	}
	if len(samples) > 61 {
		samples = samples[len(samples)-61:]
	}
	w.samples[kind] = samples
	last := w.last[kind]
	var snapshot WindowSnapshot
	if last != nil {
		value, basis := last.Value, last.Basis
		snapshot.TokensPerSecond = &value
		snapshot.Basis = &basis
		measuredAt := time.UnixMilli(last.MeasuredAt).UTC().Format("2006-01-02T15:04:05.000Z07:00")
		snapshot.MeasuredAt = &measuredAt
	}
	if len(samples) > 0 {
		peak := samples[0].value
		for _, sample := range samples[1:] {
			if sample.value > peak {
				peak = sample.value
			}
		}
		snapshot.Peak60Seconds = &peak
	}
	return snapshot
}
