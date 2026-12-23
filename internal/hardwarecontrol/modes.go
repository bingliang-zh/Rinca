package hardwarecontrol

import (
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"time"

	controlv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
)

// The modes file is the client's single-file mode catalog: adding a pack,
// retiring a mode or retitling one is a file edit, not a build. Steps are
// plain shell lines the agent runs through `sh -c`; the only structured
// fields are the ones no command can express:
//
//   - hybrid: whether the mode runs ComfyUI alongside the engine. It drives
//     the Breeze TTS coordination and the observed classification.
//   - servesPack: the Basalt pack the mode's start steps write into the
//     Basalt config, so the observed reading can name the mode from the
//     host's live configuration.
//   - readyProbe: which health endpoint the agent polls once the start
//     steps return ("inference" or "tensorfold").
//   - timeoutSeconds: the per-step bound; the shell line alone is the rest
//     of the step.
//
// A switch runs the outgoing mode's stop steps (best effort) and the
// incoming mode's start steps (first failure aborts into the snapshot
// rollback), then waits on the probe and verifies the reading before the
// compatibility layer is switched.

// Step is one shell command of a mode's stop or start list, with an optional
// per-step timeout.
type Step struct {
	Cmd            string `json:"cmd"`
	TimeoutSeconds int    `json:"timeoutSeconds,omitempty"`
}

// UnmarshalJSON accepts a plain string or an object with a timeout.
func (s *Step) UnmarshalJSON(data []byte) error {
	if len(data) > 0 && data[0] == '"' {
		var line string
		if err := json.Unmarshal(data, &line); err != nil {
			return err
		}
		s.Cmd = line
		return nil
	}
	var raw struct {
		Cmd            string `json:"cmd"`
		TimeoutSeconds int    `json:"timeoutSeconds"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	s.Cmd = raw.Cmd
	s.TimeoutSeconds = raw.TimeoutSeconds
	return nil
}

// ConfiguredMode is one entry of the modes file.
type ConfiguredMode struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	Hybrid        bool   `json:"hybrid,omitempty"`
	ServesPack    string `json:"servesPack,omitempty"`
	ReadyProbe    string `json:"readyProbe,omitempty"`
	CompatProfile string `json:"compatProfile,omitempty"`
	Stop          []Step `json:"stop"`
	Start         []Step `json:"start"`
}

// modeIDPattern is the id shape the contract allows (see control.proto).
var modeIDPattern = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)

// DefaultStepTimeout bounds one stop or start step; a step may raise it with
// timeoutSeconds (the TensorFold prepare alone runs for hours).
var DefaultStepTimeout = 10 * time.Minute

// The Basalt packs the default catalog serves, and the aliases the engine
// advertises for them. The pack paths are relative to the Basalt deploy's
// working directory, as its config keeps them.
const (
	BasaltQwenPack     = "models/Qwen3.8-FN-Uncensored-NVFP4-DQ6_K.basalt"
	BasaltMistralPack  = "models/Mistral-5-Nano-Preview-MXFP4.basalt"
	BasaltQwenAlias    = "qwen3.8-flash-next"
	BasaltMistralAlias = "mistral-5-nano"
)

// The one-line Basalt config rewrite the pack modes share: models[0] gains
// the pack and its alias, everything else (kv cache, resident experts,
// vision, context) stays as deployed.
func basaltConfigStep(pack, alias string) Step {
	// The path rides BASALT_CONFIG so a test host can point the catalog at a
	// stand-in file; agents export their configured path under the same name.
	return Step{Cmd: fmt.Sprintf(
		"F=\"${BASALT_CONFIG:-${HOME:?}/Services/basalt/basalt_config.json}\"; jq --arg p %q --arg a %q '.models[0].model=$p | .models[0].alias=$a' \"$F\" > \"$F.tmp\" && mv \"$F.tmp\" \"$F\"",
		pack, alias)}
}

// defaultModes mirrors the catalog the v0.18.0 agent shipped, minus the
// retired Strata mode: a host without a modes file keeps serving what it
// served, and Strata comes back only through a modes file that lists it.
func defaultModes() []ConfiguredMode {
	stopBasalt := []Step{{Cmd: "systemctl --user stop basalt.service || true"}}
	stopTensorFold := []Step{{Cmd: "systemctl --user stop tensorfold-qwen38.service || true"}}
	stopStrata := []Step{{Cmd: "systemctl --user stop strata.service || true"}}
	stopComfy := []Step{{Cmd: "docker stop --time 20 comfyui || true"}}
	// stopShared retires every rival engine and the container; the start
	// steps are self-sufficient, so a switch from an unknown host state is
	// still safe.
	stopShared := append(append(append([]Step{}, stopComfy...), stopTensorFold...), stopStrata...)
	// restartBasalt makes the engine read the rewritten config; the heavy
	// wait is the ready probe, not the systemd job.
	restartBasalt := Step{Cmd: "systemctl --user restart basalt.service"}

	qwenStart := append(append(append([]Step{}, stopShared...),
		basaltConfigStep(BasaltQwenPack, BasaltQwenAlias)), restartBasalt)
	mistralStart := append(append(append([]Step{}, stopShared...),
		basaltConfigStep(BasaltMistralPack, BasaltMistralAlias)), restartBasalt)

	basaltExclusive := ConfiguredMode{
		ID: "basalt", Label: "Basalt", ServesPack: BasaltQwenPack,
		ReadyProbe: "inference", CompatProfile: "basalt",
		Stop:  stopBasalt,
		Start: qwenStart,
	}
	// Model facts ride the "basalt" profile: the compatibility layer reads
	// them from the running engine's own model rows, so one profile serves
	// every pack and no per-alias entry is compiled.
	basaltMistral := ConfiguredMode{
		ID: "basalt-mistral-5-nano", Label: "Mistral 5 nano", ServesPack: BasaltMistralPack,
		ReadyProbe: "inference", CompatProfile: "basalt",
		Stop:  stopBasalt,
		Start: mistralStart,
	}
	basaltHybrid := ConfiguredMode{
		ID: "basalt-comfyui", Label: "Hybrid", Hybrid: true, ServesPack: BasaltQwenPack,
		ReadyProbe: "inference", CompatProfile: "basalt",
		Stop: append(append([]Step{}, stopComfy...), stopBasalt...),
		// The hybrid serves the qwen pack: ComfyUI starts only after the
		// engine is verified, so it never competes for the loading memory.
		Start: append(append(append(append(append([]Step{}, stopTensorFold...), stopStrata...),
			basaltConfigStep(BasaltQwenPack, BasaltQwenAlias)), restartBasalt), Step{Cmd: "docker start comfyui"}),
	}
	tensorFold := ConfiguredMode{
		ID: "tensorfold", Label: "TensorFold",
		ReadyProbe: "tensorfold", CompatProfile: "tensorfold-qwen38",
		Stop: stopTensorFold,
		// Preparation downloads and validates the image and checkpoint and
		// may run for hours; it gets its own timeout.
		Start: append(append(append(append(append([]Step{}, stopComfy...), stopStrata...), stopBasalt...),
			Step{Cmd: `"${HOME:?}/Services/tensorfold-qwen38/scripts/prepare.sh"`, TimeoutSeconds: 21600}),
			Step{Cmd: "systemctl --user start tensorfold-qwen38.service"}),
	}
	return []ConfiguredMode{basaltHybrid, basaltExclusive, basaltMistral, tensorFold}
}

// modesFileState is the last good parse of the modes file, keyed by stamp.
type modesFileState struct {
	stamp int64
	modes []ConfiguredMode
}

// modeFileError reports a modes file that parses but carries no usable
// catalog; control refuses rather than guessing.
type modeFileError struct{ message string }

func (e *modeFileError) Error() string { return e.message }

// modeCatalog returns the role's live catalog: the modes file when present,
// the built-in defaults otherwise. The parse is cached by modification time,
// so an edit takes effect on the next request without a restart, and a
// broken edit keeps the last good catalog until the file parses again.
func (c *Controller) modeCatalog() ([]ConfiguredMode, error) {
	path := c.modesFilePath()
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return defaultModes(), nil
		}
		return nil, err
	}
	stamp := info.ModTime().UnixNano()

	c.modesMu.Lock()
	cached := c.modesCache
	c.modesMu.Unlock()
	if cached != nil && cached.stamp == stamp {
		return cached.modes, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var parsed struct {
		Version int              `json:"version"`
		Modes   []ConfiguredMode `json:"modes"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		if cached != nil {
			return cached.modes, nil
		}
		return nil, &modeFileError{fmt.Sprintf("%s does not parse: %v", path, err)}
	}
	modes, err := validateModes(parsed.Modes)
	if err != nil {
		if cached != nil {
			return cached.modes, nil
		}
		return nil, err
	}
	state := &modesFileState{stamp: stamp, modes: modes}
	c.modesMu.Lock()
	c.modesCache = state
	c.modesMu.Unlock()
	return modes, nil
}

// validateModes rejects the catalog shapes that would make a switch or an
// observed reading ambiguous: duplicate ids and two modes claiming the same
// pack for the same workload shape.
func validateModes(modes []ConfiguredMode) ([]ConfiguredMode, error) {
	out := make([]ConfiguredMode, 0, len(modes))
	seenID := map[string]bool{}
	seenPack := map[string]bool{}
	for _, mode := range modes {
		if !modeIDPattern.MatchString(mode.ID) {
			return nil, &modeFileError{fmt.Sprintf("mode id %q is not a contract id", mode.ID)}
		}
		if mode.Label == "" {
			return nil, &modeFileError{fmt.Sprintf("mode %q has no label", mode.ID)}
		}
		if len(mode.Start) == 0 {
			return nil, &modeFileError{fmt.Sprintf("mode %q has no start steps", mode.ID)}
		}
		if seenID[mode.ID] {
			return nil, &modeFileError{fmt.Sprintf("mode id %q appears twice", mode.ID)}
		}
		seenID[mode.ID] = true
		if mode.ServesPack != "" {
			key := mode.ServesPack + "\x00" + fmt.Sprint(mode.Hybrid)
			if seenPack[key] {
				return nil, &modeFileError{fmt.Sprintf("two modes claim pack %q (hybrid=%v)", mode.ServesPack, mode.Hybrid)}
			}
			seenPack[key] = true
		}
		out = append(out, mode)
	}
	if len(out) == 0 {
		return nil, &modeFileError{"the modes file lists no modes"}
	}
	return out, nil
}

// configuredModes is the role's catalog. The Spark cluster keeps its fixed
// profile set: its hosts are fleet-managed and its recipes are code.
func (c *Controller) configuredModes() ([]ConfiguredMode, error) {
	if c.Role == controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA {
		return c.modeCatalog()
	}
	return []ConfiguredMode{
		{ID: string(ModeGLM), Label: "GLM 5.3", CompatProfile: "tensorfold-glm"},
		{ID: string(ModeDSV41), Label: "DS 4.1f", CompatProfile: "tensorfold-dsv41"},
	}, nil
}

// configuredMode finds one catalog entry by id.
func (c *Controller) configuredMode(mode Mode) (ConfiguredMode, bool) {
	modes, err := c.configuredModes()
	if err != nil {
		return ConfiguredMode{}, false
	}
	for _, candidate := range modes {
		if candidate.ID == string(mode) {
			return candidate, true
		}
	}
	return ConfiguredMode{}, false
}

// Modes lists the profiles this controller's role accepts, in catalog order.
func (c *Controller) Modes() []Mode {
	modes, err := c.configuredModes()
	if err != nil {
		return nil
	}
	out := make([]Mode, 0, len(modes))
	for _, mode := range modes {
		out = append(out, Mode(mode.ID))
	}
	return out
}

// ModeCatalog returns the contract entries for this role's modes, in display
// order; the hub renders it without knowing the mode families.
func (c *Controller) ModeCatalog() []*controlv1.ModeCatalogEntry {
	modes, err := c.configuredModes()
	if err != nil {
		return nil
	}
	out := make([]*controlv1.ModeCatalogEntry, 0, len(modes))
	for _, mode := range modes {
		out = append(out, &controlv1.ModeCatalogEntry{Id: mode.ID, Label: mode.Label})
	}
	return out
}

// modeWantsBreeze reports whether the mode's verified state includes managed
// Breeze TTS: the hybrid runs it alongside the engine. The answer follows the
// modes file, so a newly added hybrid mode is honored without a rebuild.
func (c *Controller) modeWantsBreeze(mode string) bool {
	spec, ok := c.configuredMode(Mode(mode))
	return ok && spec.Hybrid
}
