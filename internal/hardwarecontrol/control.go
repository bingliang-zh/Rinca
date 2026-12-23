// Package hardwarecontrol runs the fixed-profile mode controller for one host.
//
// A profile is a mutually exclusive GPU workload arrangement, and switching one
// involves real side effects: rewriting the inference server's VRAM reserve,
// restarting its service, and starting or stopping a container. Every switch is
// recorded so an interrupted operation is visible after a restart instead of
// silently half-applied.
package hardwarecontrol

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/bingliang-zh/Rinca/internal/privatefs"
	controlv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
)

// Codes the Hub surfaces to operators. They are contract-visible strings.
const (
	CodeModeInvalid        = "mode_invalid"
	CodeOperationPending   = "operation_pending"
	CodeCommandFailed      = "command_failed"
	CodeRoleInvalid        = "controller_role_invalid"
	CodeDockerMissing      = "docker_unavailable"
	CodeConfigMissing      = "strata_config_unavailable"
	CodeConfigInvalid      = "strata_config_invalid"
	CodeReserveMissing     = "strata_reserve_missing"
	CodeVerification       = "strata_mode_verification_failed"
	CodeSparkVerify        = "spark_mode_verification_failed"
	CodeServiceNotReady    = "inference_service_not_ready"
	CodeStrataNotReady     = "strata_not_ready"
	CodeComfyStopTimeout   = "comfyui_stop_timeout"
	CodeComfyStartTimed    = "comfyui_start_timeout"
	CodeProfileStopTimeout = "spark_profile_stop_timeout"
	CodeRollbackFailed     = "rollback_failed"
	CodeAgentRestarted     = "agent_restarted"
)

// TensorFoldUnit is the Rebecca user unit for the TensorFold recipe.
const TensorFoldUnit = "tensorfold-qwen38.service"

// BasaltUnit is the Rebecca user unit for the Basalt recipe (the Strata fork).
const BasaltUnit = "basalt.service"

// BasaltConfigPath is the Rebecca Basalt server config the pack modes rewrite
// to select which pack the engine serves. The observed reading uses it to name
// the active mode; the rewrite itself is a shell step from the modes file.
func BasaltConfigPath() string {
	return privatefs.UserPath("Services/basalt/basalt_config.json")
}

func DefaultStrataConfig() string {
	return privatefs.UserPath("Services/strata-nvfp4-20261027/strata-nvfp4-coexist.json")
}

// DefaultModesFile is where the client's mode catalog lives when the env does
// not name another path.
func DefaultModesFile() string {
	return privatefs.UserPath(".device-compat-managed/modes.json")
}

// Strata VRAM reserve values, in MiB. Exclusive mode leaves headroom for background
// GPU services; the Basalt hybrid leaves room for ComfyUI through Basalt's
// own fixed memory budget.
const (
	StrataExclusiveReserveMiB = 12288
)

// TensorFold readiness bounds. Prepare downloads and validates before the
// service is started; readiness is then bounded separately from systemd start.
var (
	TensorFoldPrepareTimeout = 6 * time.Hour
	TensorFoldStartTimeout   = 90 * time.Second
	TensorFoldReadyTimeout   = 1800 * time.Second
)

// WaitPollInterval paces readiness polling. Tests shorten it.
var (
	WaitPollInterval = 2 * time.Second
	lookPath         = exec.LookPath
)

// EngineCompatTimeout bounds recreating and probing the compatibility proxy.
// Docker recreation normally takes seconds; the extra headroom avoids failing a
// healthy switch when a registry-backed image is first pulled.
const EngineCompatTimeout = 5 * time.Minute

// Endpoints names the things a controller controls. The fleet defaults are the
// reviewed deployment paths; they are configurable because a host may keep the
// inference server elsewhere, and because it is the only way to exercise a real
// switch against a stand-in host.
type Endpoints struct {
	Systemctl           string
	Docker              string
	HealthURL           string
	TensorFoldHealthURL string
}

// DefaultEndpoints is the fleet layout.
var DefaultEndpoints = Endpoints{
	Systemctl:           "/usr/bin/systemctl",
	Docker:              "docker",
	HealthURL:           "http://127.0.0.1:8080/health",
	TensorFoldHealthURL: "http://127.0.0.1:8889/health",
}

func (e Endpoints) withDefaults() Endpoints {
	if e.Systemctl == "" {
		e.Systemctl = DefaultEndpoints.Systemctl
	}
	if e.Docker == "" {
		e.Docker = DefaultEndpoints.Docker
	}
	if e.HealthURL == "" {
		e.HealthURL = DefaultEndpoints.HealthURL
	}
	if e.TensorFoldHealthURL == "" {
		e.TensorFoldHealthURL = DefaultEndpoints.TensorFoldHealthURL
	}
	return e
}

// Error is a controller failure carrying one contract code.
type Error struct{ Code string }

func (e Error) Error() string { return e.Code }

func fail(code string) Error { return Error{Code: code} }

// CodeOf reports the contract code for any error, defaulting to command_failed.
func CodeOf(err error) string {
	var controller Error
	if errors.As(err, &controller) {
		return controller.Code
	}
	return CodeCommandFailed
}

// Command runs one external command and returns trimmed stdout.
type Command func(ctx context.Context, timeout time.Duration, argv ...string) (string, error)

// Controller is the host-side controller.
type Controller struct {
	Role            controlv1.ControllerRole
	StrataConfig    string
	StateFile       string
	ComfyContainer  string
	ManageBreezeTTS bool
	StrataUnit      string
	TensorFoldUnit  string
	BasaltUnit      string
	BasaltConfig    string
	// ModesFile is the client's modes.json path; empty means the deployed
	// default location.
	ModesFile string
	// TensorFoldPrepareCommand downloads/builds the TensorFold image and
	// checkpoint before the unit is started. It is idempotent.
	TensorFoldPrepareCommand string
	// CompatProfileNotifier aligns the in-process compatibility layer with the
	// engine whose health has already been verified. It is called after every
	// verified switch and at startup reconciliation; a failure fails the
	// transition so the rollback restores the previous engine. A nil notifier
	// is only for tests that do not serve the data plane.
	CompatProfileNotifier func(profile string) error
	// The standalone Rebecca agent still switches the legacy sidecar.
	EngineCompatCommand string
	Run                 Command
	Endpoints           Endpoints

	mu sync.Mutex

	// modesMu guards the modes-file cache alone. It is separate from mu
	// because the catalog is read on paths that already hold mu (SetMode's
	// validation, Observed under a pending operation), and re-locking mu
	// there would deadlock.
	modesMu    sync.Mutex
	modesCache *modesFileState
}

func (c *Controller) endpoints() Endpoints { return c.Endpoints.withDefaults() }

// SparkUnits maps each Spark inference profile to its systemd unit. Keep the
// existing mode IDs for compatibility with deployed Hubs and agents.
var SparkUnits = map[string]string{
	"glm":        "tensorfold-glm53.service",
	"dsv41":      "tensorfold-dsv41.service",
	"dsv41-1214": "tensorfold-dsv41-1214.service",
}

// SparkTimeouts bound how long a Spark profile may take to become ready.
var SparkTimeouts = map[string]time.Duration{
	"glm":        2700 * time.Second,
	"dsv41":      4500 * time.Second,
	"dsv41-1214": 4500 * time.Second,
}

// SparkStopTimeout bounds stopping the replaced profile and waiting for the
// inactive state. Both profiles stop in well under a minute; the value leaves
// room for a node that is busy releasing GPU memory. Tests shorten it.
var SparkStopTimeout = 180 * time.Second

// OtherSparkProfiles returns every Spark profile a switch away from name has
// to retire. The three Spark engines are mutually exclusive: each needs the
// whole pair's memory, so retirement covers all profiles other than the
// incoming one, not just one rival.
func OtherSparkProfiles(name string) []string {
	var out []string
	for other := range SparkUnits {
		if other != name {
			out = append(out, other)
		}
	}
	slices.Sort(out)
	return out
}

// OtherSparkProfile returns the Spark profile a two-way switch replaces.
func OtherSparkProfile(name string) string {
	switch name {
	case "glm":
		return "dsv41"
	case "dsv41":
		return "glm"
	default:
		return ""
	}
}

// basaltConfig returns the deployed Rebecca Basalt config path while allowing
// tests to point at a stand-in file.
func (c *Controller) basaltConfig() string {
	if c.BasaltConfig != "" {
		return c.BasaltConfig
	}
	return BasaltConfigPath()
}

// modesFilePath returns the configured modes file path while allowing tests
// to point at a stand-in file.
func (c *Controller) modesFilePath() string {
	if c.ModesFile != "" {
		return c.ModesFile
	}
	return DefaultModesFile()
}

// ConfiguredCompatProfile returns the compatibility profile one catalog mode
// rides on, consulting the modes file rather than the compiled registry.
func (c *Controller) ConfiguredCompatProfile(mode string) (string, bool) {
	spec, ok := c.configuredMode(Mode(mode))
	return spec.CompatProfile, ok
}

// Modes lists the profiles this controller's role accepts: the modes file's
// catalog (modes.go), so editing the file re-offers modes without a rebuild.

// active reports whether one systemd unit is active. Rebecca's units are user
// units; Spark's are system units.
func (c *Controller) active(ctx context.Context, unit string) (bool, error) {
	argv := []string{c.endpoints().Systemctl}
	if c.Role == controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA {
		argv = append(argv, "--user")
	}
	argv = append(argv, "is-active", unit)
	out, err := c.run(ctx, 20*time.Second, argv...)
	if err != nil && strings.TrimSpace(out) == "" {
		return false, nil
	}
	return strings.TrimSpace(out) == "active", nil
}

func (c *Controller) run(ctx context.Context, timeout time.Duration, argv ...string) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	return c.Run(ctx, timeout, argv...)
}

func (c *Controller) containerRunning(ctx context.Context) (bool, error) {
	if _, err := lookPath(c.endpoints().Docker); err != nil {
		return false, fail(CodeDockerMissing)
	}
	out, err := c.run(ctx, 20*time.Second, c.endpoints().Docker, "inspect", "--format", "{{.State.Running}}", c.ComfyContainer)
	if err != nil && strings.TrimSpace(out) == "" {
		return false, nil
	}
	return strings.TrimSpace(out) == "true", nil
}

// strataConfig reads the inference server configuration.
func (c *Controller) strataConfig() (map[string]any, error) {
	data, err := os.ReadFile(c.StrataConfig)
	if err != nil {
		return nil, fail(CodeConfigMissing)
	}
	var value map[string]any
	if err := json.Unmarshal(data, &value); err != nil {
		return nil, fail(CodeConfigInvalid)
	}
	if _, ok := value["args"].([]any); !ok {
		return nil, fail(CodeConfigInvalid)
	}
	return value, nil
}

// Reserve reports the configured --vram-reserve-mib value, if present.
func (c *Controller) Reserve() (uint32, bool) {
	value, err := c.strataConfig()
	if err != nil {
		return 0, false
	}
	return reserveFromConfig(value)
}

// reserveFromConfig reads the flag value. The CLI argument is written as a
// string, but a hand-edited file may hold a number, and both must classify the
// same way rather than silently reporting a mixed host.
func reserveFromConfig(value map[string]any) (uint32, bool) {
	args, _ := value["args"].([]any)
	for i, arg := range args {
		if text, _ := arg.(string); text != "--vram-reserve-mib" || i+1 >= len(args) {
			continue
		}
		switch raw := args[i+1].(type) {
		case string:
			parsed, err := strconv.ParseUint(strings.TrimSpace(raw), 10, 32)
			if err != nil {
				return 0, false
			}
			return uint32(parsed), true
		case float64:
			if raw < 0 || raw != math.Trunc(raw) {
				return 0, false
			}
			return uint32(raw), true
		default:
			return 0, false
		}
	}
	return 0, false
}

// writeReserve rewrites the reserve in place, preserving the file mode and
// writing atomically so a crash cannot leave the inference server unreadable.
func (c *Controller) writeReserve(reserveMiB uint32) error {
	value, err := c.strataConfig()
	if err != nil {
		return err
	}
	args, _ := value["args"].([]any)
	replaced := false
	for i, arg := range args {
		if text, _ := arg.(string); text == "--vram-reserve-mib" && i+1 < len(args) {
			args[i+1] = strconv.FormatUint(uint64(reserveMiB), 10)
			replaced = true
			break
		}
	}
	if !replaced {
		return fail(CodeReserveMissing)
	}
	value["args"] = args
	encoded, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return fail(CodeConfigInvalid)
	}
	encoded = append(encoded, '\n')

	info, err := os.Stat(c.StrataConfig)
	if err != nil {
		return fail(CodeConfigMissing)
	}
	temporary := c.StrataConfig + fmt.Sprintf(".%d.tmp", os.Getpid())
	handle, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, info.Mode().Perm())
	if err != nil {
		return fail(CodeCommandFailed)
	}
	defer os.Remove(temporary)
	if _, err := handle.Write(encoded); err != nil {
		handle.Close()
		return fail(CodeCommandFailed)
	}
	if err := handle.Sync(); err != nil {
		handle.Close()
		return fail(CodeCommandFailed)
	}
	if err := handle.Close(); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Chmod(temporary, info.Mode().Perm()); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Rename(temporary, c.StrataConfig); err != nil {
		return fail(CodeCommandFailed)
	}
	return nil
}

// ready probes the inference server health endpoint.
func (c *Controller) strataReady(ctx context.Context) bool {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.endpoints().HealthURL, nil)
	if err != nil {
		return false
	}
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	defer func() { _, _ = io.Copy(io.Discard, response.Body); response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, 64*1024))
	if err != nil {
		return false
	}
	var health map[string]any
	if err := json.Unmarshal(body, &health); err != nil {
		return false
	}
	status, _ := health["status"].(string)
	warming, _ := health["warming"].(bool)
	return status == "ok" && !warming
}

// prepare command returns the idempotent download/build entrypoint.
func (c *Controller) tensorFoldPrepareCommand() string {
	if c.TensorFoldPrepareCommand != "" {
		return c.TensorFoldPrepareCommand
	}
	return privatefs.UserPath("Services/tensorfold-qwen38/scripts/prepare.sh")
}

// notifyCompat aligns the hub-facing compatibility layer with the engine whose
// health has already been verified. In the merged hub-engine-daemon binary this is
// one in-process call; a failure fails the transition and the rollback
// restores the previous engine, so a mismatch cannot become a mode-control
// success that only later surfaces as unavailable inference.
func (c *Controller) notifyCompat(ctx context.Context, profile string) error {
	if c.CompatProfileNotifier != nil {
		return c.CompatProfileNotifier(profile)
	}
	return c.switchLegacyCompat(ctx, profile)
}

func (c *Controller) switchLegacyCompat(ctx context.Context, profile string) error {
	if c.CompatProfileNotifier != nil || c.EngineCompatCommand == "" {
		return nil
	}
	if _, err := c.run(ctx, EngineCompatTimeout, c.EngineCompatCommand, profile); err != nil {
		return fail(CodeVerification)
	}
	return nil
}

// ReconcileCompat aligns the compatibility layer with the host's observed mode
// at startup. The agent is the only writer of the layer's profile, so this is
// also how a rebooted host comes back without compat persisting anything.
func (c *Controller) ReconcileCompat(ctx context.Context) error {
	if c.CompatProfileNotifier == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.LoadOperation().Pending() {
		return nil
	}
	observed, err := c.Observed(ctx)
	if err != nil {
		return err
	}
	if observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
		return nil
	}
	spec, ok := c.configuredMode(Mode(observed.GetModeId()))
	if !ok {
		return nil
	}
	return c.notifyCompat(ctx, spec.CompatProfile)
}

func (c *Controller) tensorFoldReady(ctx context.Context) bool {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, c.endpoints().TensorFoldHealthURL, nil)
	if err != nil {
		return false
	}
	client := &http.Client{Timeout: 3 * time.Second}
	response, err := client.Do(request)
	if err != nil {
		return false
	}
	defer func() { _, _ = io.Copy(io.Discard, response.Body); response.Body.Close() }()
	body, err := io.ReadAll(io.LimitReader(response.Body, 64*1024))
	if err != nil {
		return false
	}
	var health map[string]any
	if err := json.Unmarshal(body, &health); err != nil {
		return false
	}
	status, _ := health["status"].(string)
	warming, _ := health["warming"].(bool)
	return status == "ok" && !warming
}

// Observed reports the current host state in contract terms.
func (c *Controller) Observed(ctx context.Context) (*controlv1.ObservedState, error) {
	switch c.Role {
	case controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA:
		observed, err := c.observedStrata(ctx)
		if err != nil || !c.ManageBreezeTTS {
			return observed, err
		}
		state, err := c.breezeState(ctx)
		if err != nil {
			return nil, err
		}
		service := controlv1.ServiceState_SERVICE_STATE_INACTIVE
		if state == "active" {
			service = controlv1.ServiceState_SERVICE_STATE_ACTIVE
		}
		observed.Services["breeze-tts"] = service
		if !breezeMatches(state, c.modeWantsBreeze(observed.GetModeId())) {
			observed.Mode = controlv1.HardwareMode_HARDWARE_MODE_UNSPECIFIED
			observed.ModeId = ""
			observed.Classification = controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED
			observed.Ready = false
		}
		return observed, nil
	case controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD:
		return c.observedSpark(ctx)
	default:
		return nil, fail(CodeRoleInvalid)
	}
}

func (c *Controller) observedStrata(ctx context.Context) (*controlv1.ObservedState, error) {
	tensorFold, err := c.active(ctx, c.tensorFoldUnit())
	if err != nil {
		return nil, err
	}
	if tensorFold {
		return c.observedTensorFold(ctx)
	}
	basalt, err := c.active(ctx, c.basaltUnit())
	if err != nil {
		return nil, err
	}
	if basalt {
		return c.observedBasalt(ctx)
	}

	// A missing or unreadable Strata config is not an error: the host may
	// never have had one (the modes file owns the facts, the engine describes
	// itself), and the reading then just loses the reserve signal.
	config, err := c.strataConfig()
	hasConfig := err == nil
	if err != nil && CodeOf(err) != CodeConfigMissing && CodeOf(err) != CodeConfigInvalid {
		return nil, err
	}
	reserve, hasReserve := uint32(0), false
	if hasConfig {
		reserve, hasReserve = reserveFromConfig(config)
	}
	comfy, err := c.containerRunning(ctx)
	if err != nil {
		return nil, err
	}
	unitActive, err := c.active(ctx, c.StrataUnit)
	if err != nil {
		return nil, err
	}
	ready := false
	if unitActive {
		ready = c.strataReady(ctx)
	}
	strataState := controlv1.ServiceState_SERVICE_STATE_INACTIVE
	if unitActive {
		strataState = controlv1.ServiceState_SERVICE_STATE_ACTIVE
	}
	if ready {
		strataState = controlv1.ServiceState_SERVICE_STATE_READY
	}
	comfyState := controlv1.ServiceState_SERVICE_STATE_INACTIVE
	if comfy {
		comfyState = controlv1.ServiceState_SERVICE_STATE_ACTIVE
	}

	mode := ""
	classification := controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED
	if hasReserve && reserve == StrataExclusiveReserveMiB && !comfy && ready {
		mode, classification = string(ModeStrata), controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE
	}
	observed := &controlv1.ObservedState{
		Mode: LegacyMode(Mode(mode)), ModeId: mode, Classification: classification, Ready: ready,
		Services: map[string]controlv1.ServiceState{"strata": strataState, "comfyui": comfyState},
	}
	if hasReserve {
		observed.ReserveMib = &reserve
	}
	return observed, nil
}

// observedTensorFold reports a TensorFold-only profile without requiring the
// Strata config to be readable: the two profiles are independent deployments.
func (c *Controller) observedTensorFold(ctx context.Context) (*controlv1.ObservedState, error) {
	comfy, err := c.containerRunning(ctx)
	if err != nil {
		return nil, err
	}
	ready := c.tensorFoldReady(ctx)
	tensorFoldState := controlv1.ServiceState_SERVICE_STATE_ACTIVE
	if ready {
		tensorFoldState = controlv1.ServiceState_SERVICE_STATE_READY
	}
	comfyState := controlv1.ServiceState_SERVICE_STATE_INACTIVE
	if comfy {
		comfyState = controlv1.ServiceState_SERVICE_STATE_ACTIVE
	}
	classification := controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED
	mode := ""
	if !comfy && ready {
		mode, classification = string(ModeTensorFold), controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE
	}
	return &controlv1.ObservedState{
		Mode: LegacyMode(Mode(mode)), ModeId: mode, Classification: classification, Ready: ready,
		Services: map[string]controlv1.ServiceState{"tensorfold": tensorFoldState, "comfyui": comfyState},
	}, nil
}

// tensorFoldUnit returns the deployed Rebecca unit name while allowing tests
// to point at a stand-in unit.
func (c *Controller) tensorFoldUnit() string {
	if c.TensorFoldUnit != "" {
		return c.TensorFoldUnit
	}
	return TensorFoldUnit
}

// basaltUnit returns the deployed Rebecca unit name while allowing tests
// to point at a stand-in unit.
func (c *Controller) basaltUnit() string {
	if c.BasaltUnit != "" {
		return c.BasaltUnit
	}
	return BasaltUnit
}

// basaltConfigState reads the Basalt server config's served pack and alias.
// The config is version-2 shaped: {"models": [{"model": ..., "alias": ...}], ...}.
func (c *Controller) basaltConfigState() (basaltConfig, error) {
	data, err := os.ReadFile(c.basaltConfig())
	if err != nil {
		return basaltConfig{}, fail(CodeConfigMissing)
	}
	var value struct {
		Models []struct {
			Model string `json:"model"`
			Alias string `json:"alias"`
		} `json:"models"`
	}
	if err := json.Unmarshal(data, &value); err != nil || len(value.Models) == 0 {
		return basaltConfig{}, fail(CodeConfigInvalid)
	}
	return basaltConfig{Model: value.Models[0].Model, Alias: value.Models[0].Alias}, nil
}

// basaltConfig is the Basalt server config's served pack and alias.
type basaltConfig struct {
	Model string
	Alias string
}

// observedBasalt reports a Basalt-only profile. Basalt shares Strata's upstream
// port and health shape, so readiness uses the same probe. Which Basalt mode is
// active follows the pack the config names, matched against the modes file's
// servesPack entries; with ComfyUI up the host is the pack's hybrid when the
// catalog declares one, otherwise the reading is mixed.
func (c *Controller) observedBasalt(ctx context.Context) (*controlv1.ObservedState, error) {
	comfy, err := c.containerRunning(ctx)
	if err != nil {
		return nil, err
	}
	modes, err := c.configuredModes()
	if err != nil {
		return nil, err
	}
	state, err := c.basaltConfigState()
	if err != nil {
		// A missing or unreadable Basalt config degrades the reading to mixed
		// rather than failing: the engine may not be deployed yet, and the hub
		// still needs the live unit and health states.
		state = basaltConfig{}
	}
	mode := ""
	for _, candidate := range modes {
		if candidate.ServesPack == state.Model && candidate.Hybrid == comfy {
			mode = candidate.ID
			break
		}
	}
	ready := c.strataReady(ctx)
	// The contract keeps mode_id empty unless the classification is single:
	// a not-yet-loaded engine must not advertise a profile it cannot serve.
	if !ready {
		mode = ""
	}
	basaltState := controlv1.ServiceState_SERVICE_STATE_ACTIVE
	if ready {
		basaltState = controlv1.ServiceState_SERVICE_STATE_READY
	}
	comfyState := controlv1.ServiceState_SERVICE_STATE_INACTIVE
	if comfy {
		comfyState = controlv1.ServiceState_SERVICE_STATE_ACTIVE
	}
	classification := controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED
	if mode != "" && ready {
		classification = controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE
	}
	return &controlv1.ObservedState{
		Mode: LegacyMode(Mode(mode)), ModeId: mode, Classification: classification, Ready: ready,
		Services: map[string]controlv1.ServiceState{"basalt": basaltState, "comfyui": comfyState},
	}, nil
}

func (c *Controller) observedSpark(ctx context.Context) (*controlv1.ObservedState, error) {
	active := make(map[string]bool, len(SparkUnits))
	services := make(map[string]controlv1.ServiceState, len(SparkUnits))
	started := 0
	mode := ""
	for profile, unit := range SparkUnits {
		up, err := c.active(ctx, unit)
		if err != nil {
			return nil, err
		}
		active[profile] = up
		if up {
			started++
			mode = profile
		}
		services[unit] = controlv1.ServiceState_SERVICE_STATE_INACTIVE
		if up {
			services[unit] = controlv1.ServiceState_SERVICE_STATE_ACTIVE
		}
	}
	classification := controlv1.ModeClassification_MODE_CLASSIFICATION_UNKNOWN
	switch {
	case started == 1:
		classification = controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE
	case started > 1:
		classification = controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED
		mode = ""
	}
	// A 1214 profile has no v1 enum; the legacy field stays UNSPECIFIED and
	// the mode_id carries it, which older hubs already render by id.
	return &controlv1.ObservedState{
		Mode: LegacyMode(Mode(mode)), ModeId: mode, Classification: classification, Ready: classification == controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE,
		Services: services,
	}, nil
}
