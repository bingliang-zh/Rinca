// Package devicecompat is the engine compatibility layer: it fronts one local
// inference engine and answers the hub's detection and inference traffic in
// the hub's own contract, translating per-engine dialects on the way through.
//
// One profile per engine family. A profile decides at once which routes are
// served, what the generated openapi document declares, the effort tiers per
// endpoint, and the model facts advertised. The profile lives in memory and is
// switched with SetProfile; the agent that owns mode transitions calls it
// after the new engine is verified. Until the first SetProfile the layer
// answers with an empty catalog and 503 for inference, which is the correct
// contract for a host whose engine is not up yet.
//
// Deliberately absent:
//   - Reasoning replay payloads. The hub drops `reasoning` input items and
//     `encrypted_content` for non-openai-codex models before dispatch, so no
//     engine mints or decodes an encrypted-reasoning envelope here.
//   - Effort alias normalization. Declared tiers are the engine's truly
//     distinct tiers and every other accepted spelling passes through.
//   - Frontend `off`. The hub maps `off` to the engine's off tier upstream.
package devicecompat

import (
	"fmt"
	"regexp"
	"sync"
)

type Mode string

const (
	ModeStrata     Mode = "strata"
	ModeTensorFold Mode = "tensorfold"
)

// ModelEndpointPath is one served inference shape.
type EndpointPath string

const (
	EndpointMessages        EndpointPath = "/messages"
	EndpointChatCompletions EndpointPath = "/chat/completions"
	EndpointResponses       EndpointPath = "/responses"
)

var endpointPaths = []EndpointPath{EndpointMessages, EndpointChatCompletions, EndpointResponses}

const offTier = "none"

// CompatProfile selects the engine family contract. The model facts are part
// of the table: they are per-profile constants that change with the profile,
// not with the deployment.
type CompatProfile struct {
	ID    string
	Title string
	Mode  Mode
	// Endpoints maps a served path to its declared effort tiers. An absent
	// key means the endpoint is not served; an empty slice means served
	// without effort control.
	Endpoints map[EndpointPath][]string
	// RequestHeaders are added to one endpoint's upstream request.
	RequestHeaders map[EndpointPath]map[string]string

	// Model facts. ContextLengths maps an advertised id to its context
	// window; every served id must appear. ImageInputModelIDs are the
	// advertised ids that accept image input. ModelIDRewrites maps a verbose
	// upstream id to the stable advertised id.
	UpstreamPort       int
	ContextLengths     map[string]int
	ImageInputModelIDs map[string]bool
	ModelIDRewrites    map[string]string
}

// servedEndpoints lists the paths the profile serves, in contract order.
func (p *CompatProfile) servedEndpoints() []EndpointPath {
	var served []EndpointPath
	for _, path := range endpointPaths {
		if _, ok := p.Endpoints[path]; ok {
			served = append(served, path)
		}
	}
	return served
}

// hostProfiles is the static per-host profile set. One binary serves every
// host; the deployment picks the set with the host id.
var hostProfiles = map[string]map[string]*CompatProfile{
	"rebecca": {
		"strata": {
			ID:    "strata",
			Title: "Strata (engine compatibility layer)",
			Mode:  ModeStrata,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "low", "medium", "xhigh"},
				EndpointChatCompletions: {offTier, "low", "medium", "xhigh"},
				EndpointMessages:        {offTier, "low", "medium", "xhigh"},
			},
			RequestHeaders: map[EndpointPath]map[string]string{
				EndpointMessages: {"anthropic-version": "2023-06-01"},
			},
			UpstreamPort:       8080,
			ContextLengths:     map[string]int{"qwen3.8-flash-next": 262144},
			ImageInputModelIDs: map[string]bool{"qwen3.8-flash-next": true},
			ModelIDRewrites:    map[string]string{"qwen3.8-flash-next-nvfp4-gptq": "qwen3.8-flash-next"},
		},
		"tensorfold-qwen38": {
			ID:    "tensorfold-qwen38",
			Title: "TensorFold Qwen3.8-Flash-Next (engine compatibility layer)",
			Mode:  ModeTensorFold,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "low", "medium", "xhigh"},
				EndpointChatCompletions: {offTier, "low", "medium", "xhigh"},
				EndpointMessages:        {offTier, "low", "medium", "xhigh"},
			},
			UpstreamPort:       8889,
			ContextLengths:     map[string]int{"qwen3.8-flash-next": 262144},
			ImageInputModelIDs: map[string]bool{"qwen3.8-flash-next": true},
			ModelIDRewrites:    map[string]string{"Qwen3.8-Flash-Next": "qwen3.8-flash-next"},
		},
		"basalt": {
			ID:    "basalt",
			Title: "Basalt (engine compatibility layer)",
			Mode:  ModeStrata,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "low", "medium", "xhigh"},
				EndpointChatCompletions: {offTier, "low", "medium", "xhigh"},
				EndpointMessages:        {offTier, "low", "medium", "xhigh"},
			},
			RequestHeaders: map[EndpointPath]map[string]string{
				EndpointMessages: {"anthropic-version": "2023-06-01"},
			},
			UpstreamPort:       8080,
			ContextLengths:     map[string]int{"qwen3.8-flash-next": 262144},
			ImageInputModelIDs: map[string]bool{"qwen3.8-flash-next": true},
			ModelIDRewrites:    map[string]string{"Qwen3.8-Flash-Next NVIDIA-NVFP4": "qwen3.8-flash-next"},
		},
		"basalt-mistral-5-nano": {
			ID:    "basalt-mistral-5-nano",
			Title: "Basalt Mistral 5 Nano (engine compatibility layer)",
			Mode:  ModeStrata,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "low", "medium", "xhigh"},
				EndpointChatCompletions: {offTier, "low", "medium", "xhigh"},
				EndpointMessages:        {offTier, "low", "medium", "xhigh"},
			},
			RequestHeaders: map[EndpointPath]map[string]string{
				EndpointMessages: {"anthropic-version": "2023-06-01"},
			},
			UpstreamPort:       8080,
			ContextLengths:     map[string]int{"mistral-5-nano": 262144},
			ImageInputModelIDs: map[string]bool{"mistral-5-nano": true},
			ModelIDRewrites:    map[string]string{},
		},
	},
	"spark": {
		"tensorfold-dsv41": {
			ID:    "tensorfold-dsv41",
			Title: "TensorFold DSv4.1f (engine compatibility layer)",
			Mode:  ModeTensorFold,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "minimal", "low", "medium", "high", "xhigh", "max"},
				EndpointChatCompletions: {offTier, "minimal", "low", "medium", "high", "xhigh", "max"},
				EndpointMessages:        {},
			},
			UpstreamPort:       8080,
			ContextLengths: map[string]int{
				"DeepSeek-V4.1-Flash-1017": 262144,
				"DeepSeek-V4.1-Flash-1214": 1048576,
			},
			ImageInputModelIDs: map[string]bool{
				"DeepSeek-V4.1-Flash-1017": true,
				"DeepSeek-V4.1-Flash-1214": true,
			},
		},
		"tensorfold-glm": {
			ID:    "tensorfold-glm",
			Title: "TensorFold GLM-5.3 (engine compatibility layer)",
			Mode:  ModeTensorFold,
			Endpoints: map[EndpointPath][]string{
				EndpointResponses:       {offTier, "low", "high", "max"},
				EndpointChatCompletions: {offTier, "low", "high", "max"},
			},
			UpstreamPort:       8080,
			ContextLengths:     map[string]int{"GLM-5.3-Flash-EXL3": 1048576},
			ImageInputModelIDs: map[string]bool{"GLM-5.3-Flash-EXL3": true},
		},
	},
}

// HostID is the deployment's host identity. The zero value is rebecca.
type HostID string

const HostRebecca HostID = "rebecca"
const HostSpark HostID = "spark"

// ResolveHost returns the profile table for one host.
func ResolveHost(host HostID) (map[string]*CompatProfile, error) {
	profiles, ok := hostProfiles[string(host)]
	if !ok {
		return nil, fmt.Errorf("unknown host %q (known: rebecca, spark)", host)
	}
	return profiles, nil
}

// Catalog describes one profile for the hub's dynamic mode and model
// directory; the hub renders it without knowing the engine families.
type CatalogProfile struct {
	ID             string              `json:"id"`
	Title          string              `json:"title"`
	Mode           Mode                `json:"mode"`
	Endpoints      map[string][]string `json:"endpoints"`
	ContextLengths map[string]int      `json:"context_lengths"`
}

// Catalog lists every profile this host can serve.
func Catalog(host HostID) []CatalogProfile {
	profiles := hostProfiles[string(host)]
	out := make([]CatalogProfile, 0, len(profiles))
	for _, profile := range profiles {
		endpoints := make(map[string][]string, len(profile.Endpoints))
		for path, tiers := range profile.Endpoints {
			endpoints[string(path)] = append([]string(nil), tiers...)
		}
		contexts := make(map[string]int, len(profile.ContextLengths))
		for id, length := range profile.ContextLengths {
			contexts[id] = length
		}
		out = append(out, CatalogProfile{
			ID: profile.ID, Title: profile.Title, Mode: profile.Mode,
			Endpoints: endpoints, ContextLengths: contexts,
		})
	}
	return out
}

var hostPattern = regexp.MustCompile(`^[a-z0-9-]+$`)

// Compat owns the mutable layer state: the active profile and its telemetry.
// SetProfile is called by the control module after a verified engine switch
// and by the startup reconciliation.
type Compat struct {
	upstreamHost string

	mu        sync.RWMutex
	profiles  map[string]*CompatProfile
	active    *CompatProfile
	telemetry *TelemetrySampler
}

// New creates the layer for one host. The telemetry sampler starts lazily
// when SetProfile selects the first engine.
func New(host HostID, upstreamHost string) (*Compat, error) {
	profiles, err := ResolveHost(host)
	if err != nil {
		return nil, err
	}
	if upstreamHost == "" {
		upstreamHost = "127.0.0.1"
	}
	return &Compat{upstreamHost: upstreamHost, profiles: profiles}, nil
}

// Profile returns the active profile, or nil before the first SetProfile.
func (c *Compat) Profile() *CompatProfile {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.active
}

// SetProfile switches the served profile. The telemetry sampler follows.
func (c *Compat) SetProfile(id string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	profile, ok := c.profiles[id]
	if !ok {
		return fmt.Errorf("unknown profile %q for this host (known: %v)", id, c.profileIDs())
	}
	c.active = profile
	if c.telemetry == nil {
		c.telemetry = NewTelemetrySampler(c.upstreamHost, profile.UpstreamPort, profile.Mode, profile.ID)
		c.telemetry.Start()
	} else {
		c.telemetry.Configure(profile.UpstreamPort, profile.Mode, profile.ID)
	}
	return nil
}

func (c *Compat) profileIDs() []string {
	ids := make([]string, 0, len(c.profiles))
	for id := range c.profiles {
		ids = append(ids, id)
	}
	return ids
}
