package devicecompat

import (
	"encoding/json"
	"strings"
	"testing"
)

func glmProfile(t *testing.T) *CompatProfile {
	t.Helper()
	spark, err := ResolveHost(HostSpark)
	if err != nil {
		t.Fatal(err)
	}
	return spark["tensorfold-glm"]
}

// Flattening namespace tools and wrapping custom tools must reverse exactly.
func TestAdaptFunctionOnlyResponsesRoundTrip(t *testing.T) {
	glm := glmProfile(t)
	request := decodeObject(t, `{
		"model": "GLM-5.3-Flash-EXL3",
		"tools": [
			{"type": "namespace", "name": "mcp__x", "description": "group",
			 "tools": [{"type": "function", "name": "query", "description": "ask"}]},
			{"type": "custom", "name": "apply_patch", "description": "patch"},
			{"type": "web_search", "search_context_size": "low"},
			{"type": "web_search_preview"}
		],
		"input": [{"type": "custom_tool_call", "call_id": "c1", "name": "apply_patch",
		           "input": "*** Add File: a\n+1\n"}]
	}`)
	map_ := newDialectMap()
	adapted, err := AdaptResponsesRequest(glm, request, map_)
	if err != nil {
		t.Fatalf("adapt: %v", err)
	}
	tools := adapted["tools"].([]any)
	if len(tools) != 2 {
		t.Fatalf("tools = %d, want 2", len(tools))
	}
	first := tools[0].(Json)
	if first["type"] != "function" {
		t.Errorf("first type = %v", first["type"])
	}
	description, _ := first["description"].(string)
	if !strings.Contains(description, "Original tool: mcp__x.query") ||
		!strings.Contains(description, "group") || !strings.Contains(description, "ask") {
		t.Errorf("first description = %q", description)
	}
	flatName := first["name"].(string)
	if !wireNamePattern.MatchString(flatName) {
		t.Errorf("flat name = %q", flatName)
	}
	second := tools[1].(Json)
	if second["type"] != "function" || second["name"] != "apply_patch" {
		t.Errorf("second = %v", second)
	}
	input := adapted["input"].([]any)
	call := input[0].(Json)
	if call["type"] != "function_call" {
		t.Errorf("input type = %v", call["type"])
	}
	if call["arguments"] != `{"input":"*** Add File: a\n+1\n"}` {
		t.Errorf("arguments = %v", call["arguments"])
	}

	result, err := AdaptResponsesResult(Json{"output": []any{
		Json{"type": "function_call", "name": flatName, "arguments": `{"q":"1"}`},
		Json{"type": "function_call", "name": "apply_patch", "arguments": `{"input":"*** Add File: a\n+1\n"}`},
	}}, map_)
	if err != nil {
		t.Fatalf("result: %v", err)
	}
	output := result["output"].([]any)
	restored := output[0].(Json)
	if restored["namespace"] != "mcp__x" || restored["name"] != "query" {
		t.Errorf("restored = %v", restored)
	}
	restored = output[1].(Json)
	if restored["type"] != "custom_tool_call" || restored["input"] != "*** Add File: a\n+1\n" {
		t.Errorf("restored custom = %v", restored)
	}
}

// Hosted search is dropped for both engine families before forwarding.
func TestDropHostedSearchBothFamilies(t *testing.T) {
	profiles := map[string]*CompatProfile{
		"strata":         mustProfile(t, "strata"),
		"tensorfold-glm": glmProfile(t),
	}
	for _, profileID := range []string{"strata", "tensorfold-glm"} {
		profile := profiles[profileID]
		map_ := newDialectMap()
		body, err := AdaptResponsesRequest(profile, decodeObject(t, `{
			"model": "model-x", "input": "hello",
			"tools": [{"type": "web_search", "search_context_size": "low"}]
		}`), map_)
		if err != nil {
			t.Fatalf("%s: %v", profileID, err)
		}
		tools := body["tools"].([]any)
		if len(tools) != 0 {
			t.Errorf("%s: tools = %v", profileID, tools)
		}
	}
}

// An unsupported tool type the engine cannot consume is a client error.
func TestUnsupportedToolType(t *testing.T) {
	glm := glmProfile(t)
	map_ := newDialectMap()
	_, err := AdaptResponsesRequest(glm, decodeObject(t, `{"tools":[{"type":"computer_use_preview"}]}`), map_)
	if err == nil {
		t.Fatal("computer_use_preview must be refused")
	}
	if _, ok := err.(*ToolRequestError); !ok {
		t.Errorf("error = %T", err)
	}
}

// Native tools stay untouched for the strata profile, and no translation is
// recorded in the map.
func TestStrataKeepsNativeTools(t *testing.T) {
	strata := mustProfile(t, "strata")
	map_ := newDialectMap()
	body, err := AdaptResponsesRequest(strata, decodeObject(t, `{
		"tools": [
			{"type": "namespace", "name": "mcp__x", "tools": [{"type": "function", "name": "query"}]},
			{"type": "custom", "name": "apply_patch"},
			{"type": "web_search"}
		]
	}`), map_)
	if err != nil {
		t.Fatalf("adapt: %v", err)
	}
	tools := body["tools"].([]any)
	if len(tools) != 2 {
		t.Fatalf("tools = %d, want 2 (search dropped)", len(tools))
	}
	if len(map_.Namespaces) != 0 || len(map_.CustomNames) != 0 {
		t.Errorf("strata must not translate: %v", map_)
	}
}

// Custom-call argument deltas are swallowed and one input.done event is
// emitted, with a fresh monotonic sequence.
func TestCustomCallSseTranslation(t *testing.T) {
	glm := glmProfile(t)
	map_ := newDialectMap()
	if _, err := AdaptResponsesRequest(glm, decodeObject(t, `{"tools":[{"type":"custom","name":"apply_patch"}]}`), map_); err != nil {
		t.Fatal(err)
	}
	events, err := AdaptSseEvent("response.output_item.added",
		`{"type":"response.output_item.added","item":{"type":"function_call","id":"i1","name":"apply_patch"}}`, map_)
	if err != nil {
		t.Fatalf("added: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("added events = %d", len(events))
	}
	delta, err := AdaptSseEvent("response.function_call_arguments.delta",
		`{"item_id":"i1","delta":"{\"input\": \""}`, map_)
	if err != nil {
		t.Fatalf("delta: %v", err)
	}
	if len(delta) != 0 {
		t.Errorf("delta events = %v", delta)
	}
	done, err := AdaptSseEvent("response.function_call_arguments.done",
		`{"type":"response.function_call_arguments.done","item_id":"i1","arguments":"{\"input\":\"hi\"}","sequence_number":7}`,
		map_)
	if err != nil {
		t.Fatalf("done: %v", err)
	}
	if len(done) != 2 {
		t.Fatalf("done events = %d", len(done))
	}
	if done[0][0] != "response.custom_tool_call_input.delta" {
		t.Errorf("first name = %q", done[0][0])
	}
	var payload map[string]any
	decoder := json.NewDecoder(strings.NewReader(done[0][1]))
	decoder.UseNumber()
	if decoder.Decode(&payload) != nil || payload["delta"] != "hi" {
		t.Errorf("delta payload = %v", payload)
	}
	decoder = json.NewDecoder(strings.NewReader(done[1][1]))
	decoder.UseNumber()
	if decoder.Decode(&payload) != nil || payload["input"] != "hi" {
		t.Errorf("done payload = %v", payload)
	}
}

// Every emitted event after translation carries a monotonic sequence number.
func TestSseSequenceIsMonotonic(t *testing.T) {
	glm := glmProfile(t)
	map_ := newDialectMap()
	if _, err := AdaptResponsesRequest(glm, decodeObject(t, `{"tools":[{"type":"custom","name":"apply_patch"}]}`), map_); err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{
		`{"type":"response.output_item.added","item":{"type":"function_call","id":"i1","name":"apply_patch","arguments":"{}"}}`,
		`{"type":"response.created"}`,
	} {
		events, err := AdaptSseEvent("", data, map_)
		if err != nil {
			t.Fatal(err)
		}
		for _, pair := range events {
			var payload map[string]any
			decoder := json.NewDecoder(strings.NewReader(pair[1]))
			decoder.UseNumber()
			if decoder.Decode(&payload) != nil {
				t.Fatalf("payload = %v", pair[1])
			}
			sequence, ok := payload["sequence_number"].(json.Number)
			if !ok {
				t.Fatalf("sequence missing: %v", payload)
			}
			if sequence.String() != itoa(map_.NextSequence-1) {
				t.Errorf("sequence = %v want %d", sequence, map_.NextSequence-1)
			}
		}
	}
}
