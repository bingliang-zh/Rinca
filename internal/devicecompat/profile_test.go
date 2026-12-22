package devicecompat

import (
	"encoding/json"
	"testing"
)

func mustProfile(t *testing.T, id string) *CompatProfile {
	t.Helper()
	profiles, err := ResolveHost(HostRebecca)
	if err != nil {
		t.Fatal(err)
	}
	profile, ok := profiles[id]
	if !ok {
		t.Fatalf("profile %q missing", id)
	}
	return profile
}

func decodeObject(t *testing.T, text string) Json {
	t.Helper()
	value, err := Decode([]byte(text))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	return value
}

// Adding an engine is one table entry; the registry must know every profile
// the host can serve and no more.
func TestHostProfileTables(t *testing.T) {
	rebecca, err := ResolveHost(HostRebecca)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"strata", "tensorfold-qwen38", "basalt"} {
		if _, ok := rebecca[id]; !ok {
			t.Errorf("rebecca missing %q", id)
		}
	}
	// Model facts ride the basalt profile and follow the running engine; no
	// per-alias profile entry is compiled.
	if len(rebecca) != 3 {
		t.Errorf("rebecca has %d profiles", len(rebecca))
	}
	spark, err := ResolveHost(HostSpark)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"tensorfold-dsv41", "tensorfold-glm"} {
		if _, ok := spark[id]; !ok {
			t.Errorf("spark missing %q", id)
		}
	}
	if len(spark) != 2 {
		t.Errorf("spark has %d profiles", len(spark))
	}
	if _, err := ResolveHost("galaxy"); err == nil {
		t.Error("unknown host must be refused")
	}
}

func TestBasaltFacts(t *testing.T) {
	profile := mustProfile(t, "basalt")
	if profile.Mode != ModeStrata || profile.UpstreamPort != 8080 {
		t.Errorf("basalt = mode %v port %d", profile.Mode, profile.UpstreamPort)
	}
	if profile.ContextLengths["qwen3.8-flash-next"] != 262144 {
		t.Errorf("basalt context = %v", profile.ContextLengths)
	}
	if !profile.ImageInputModelIDs["qwen3.8-flash-next"] {
		t.Error("basalt must advertise image input")
	}
	rewrite, ok := profile.ModelIDRewrites["Qwen3.8-Flash-Next NVIDIA-NVFP4"]
	if !ok || rewrite != "qwen3.8-flash-next" {
		t.Errorf("basalt rewrites = %v", profile.ModelIDRewrites)
	}
}

// SetProfile drives the layer state; an unknown id is refused without
// disturbing the active profile.
func TestSetProfile(t *testing.T) {
	compat, err := New(HostRebecca, "127.0.0.1")
	if err != nil {
		t.Fatal(err)
	}
	if compat.Profile() != nil {
		t.Error("a fresh layer must have no active profile")
	}
	if err := compat.SetProfile("basalt"); err != nil {
		t.Fatalf("SetProfile: %v", err)
	}
	t.Cleanup(compat.telemetry.Stop)
	if compat.Profile().ID != "basalt" {
		t.Errorf("active = %q", compat.Profile().ID)
	}
	if err := compat.SetProfile("miner-glm"); err == nil {
		t.Error("unknown profile must be refused")
	}
	if compat.Profile().ID != "basalt" {
		t.Error("the active profile must survive a refused switch")
	}
	if err := compat.SetProfile("strata"); err != nil {
		t.Fatalf("SetProfile: %v", err)
	}
	if compat.Profile().ID != "strata" {
		t.Errorf("active = %q", compat.Profile().ID)
	}
}

func TestCatalog(t *testing.T) {
	catalog := Catalog(HostRebecca)
	seen := map[string]bool{}
	for _, entry := range catalog {
		seen[entry.ID] = true
	}
	for _, id := range []string{"strata", "tensorfold-qwen38", "basalt"} {
		if !seen[id] {
			t.Errorf("catalog missing %q", id)
		}
	}
}

// The openapi document declares exactly the served endpoints and their tiers.
func TestBuildOpenApiDocument(t *testing.T) {
	spark, err := ResolveHost(HostSpark)
	if err != nil {
		t.Fatal(err)
	}
	profile := spark["tensorfold-glm"]
	document := BuildOpenApiDocument(profile)
	paths := document["paths"].(Json)
	if _, ok := paths["/v1/messages"]; ok {
		t.Error("GLM must not declare /v1/messages")
	}
	responses := paths["/v1/responses"].(Json)
	body := responses["post"].(Json)["requestBody"].(Json)
	schema := deepCopy(body).(Json)["content"].(Json)["application/json"].(Json)["schema"].(Json)
	properties := schema["properties"].(Json)
	effort := properties["reasoning"].(Json)["properties"].(Json)["effort"].(Json)
	enum := effort["enum"].([]any)
	if len(enum) != 4 || enum[0] != "none" || enum[3] != "max" {
		t.Errorf("GLM effort tiers = %v", enum)
	}
}

func TestPatchModelsPayload(t *testing.T) {
	profile := mustProfile(t, "basalt")
	payload := decodeObject(t, `{"object":"list","data":[
		{"id":"Qwen3.8-Flash-Next NVIDIA-NVFP4","object":"model","meta":{"n_ctx":8192}}
	]}`)
	patched, err := PatchModelsPayload(profile, payload)
	if err != nil {
		t.Fatalf("PatchModelsPayload: %v", err)
	}
	rows := patched["data"].([]any)
	if len(rows) != 1 {
		t.Fatalf("rows = %d", len(rows))
	}
	row := rows[0].(Json)
	if row["id"] != "qwen3.8-flash-next" {
		t.Errorf("id = %v", row["id"])
	}
	if row["max_model_len"] != jsonNumber(8192) {
		t.Errorf("max_model_len = %v (%T)", row["max_model_len"], row["max_model_len"])
	}
	modalities := row["input_modalities"].([]any)
	if len(modalities) != 2 || modalities[0] != "text" || modalities[1] != "image" {
		t.Errorf("modalities = %v", modalities)
	}
	capabilities := row["capabilities"].(Json)["supports"].(Json)
	if capabilities["input_images"] != true {
		t.Errorf("capabilities = %v", capabilities)
	}
	byEndpoint := capabilities["input_images_by_endpoint"].(Json)
	if byEndpoint["/responses"] != true || byEndpoint["/chat/completions"] != true || byEndpoint["/messages"] != true {
		t.Errorf("by endpoint = %v", byEndpoint)
	}
}

func TestBasaltContextUsesSmallerVerifiedRuntimeLimit(t *testing.T) {
	profile := mustProfile(t, "basalt")
	for _, tc := range []struct {
		raw  string
		want json.Number
	}{
		{`{"n_ctx":66661}`, jsonNumber(66661)},
		{`{"n_ctx":999999}`, jsonNumber(262144)},
		{`{"n_ctx":0}`, jsonNumber(262144)},
	} {
		payload := decodeObject(t, `{"data":[{"id":"Qwen3.8-Flash-Next NVIDIA-NVFP4","meta":`+tc.raw+`}]}`)
		patched, err := PatchModelsPayload(profile, payload)
		if err != nil {
			t.Fatal(err)
		}
		if got := patched["data"].([]any)[0].(Json)["max_model_len"]; got != tc.want {
			t.Fatalf("meta %s: got %v, want %v", tc.raw, got, tc.want)
		}
	}
}

// An engine that does not self-describe and has no profile entry still
// serves, on the conservative defaults: 256k context, text only.
func TestPatchModelsPayloadUndeclaredContext(t *testing.T) {
	profile := mustProfile(t, "strata")
	payload := decodeObject(t, `{"data":[{"id":"some-unknown-model"}]}`)
	patched, err := PatchModelsPayload(profile, payload)
	if err != nil {
		t.Fatalf("PatchModelsPayload: %v", err)
	}
	row := patched["data"].([]any)[0].(Json)
	if got := row["max_model_len"]; got != jsonNumber(DefaultAdvertisedContext) {
		t.Errorf("max_model_len = %v, want the %d default", got, DefaultAdvertisedContext)
	}
	if got := row["input_modalities"]; len(got.([]any)) != 1 || got.([]any)[0] != "text" {
		t.Errorf("input_modalities = %v, want text only", got)
	}
}

// An endpoint whose profile declares no reasoning tiers drops the standard
// `thinking: disabled`; a budget passes through.
func TestAdaptMessagesRequest(t *testing.T) {
	spark, err := ResolveHost(HostSpark)
	if err != nil {
		t.Fatal(err)
	}
	glm := spark["tensorfold-glm"]
	body := AdaptMessagesRequest(glm, decodeObject(t, `{"model":"m","thinking":{"type":"disabled"}}`))
	if _, ok := body["thinking"]; ok {
		t.Errorf("disabled thinking must be dropped: %v", body)
	}
	body = AdaptMessagesRequest(glm, decodeObject(t, `{"model":"m","thinking":{"type":"enabled","budget_tokens":1024}}`))
	if body["thinking"] == nil {
		t.Error("a thinking budget must pass through")
	}
	strata := mustProfile(t, "strata")
	body = AdaptMessagesRequest(strata, decodeObject(t, `{"model":"m","thinking":{"type":"disabled"}}`))
	if body["thinking"] == nil {
		t.Error("a tiers-declaring endpoint must not drop thinking")
	}
}

func jsonNumber(value int) json.Number { return json.Number(itoa(value)) }
