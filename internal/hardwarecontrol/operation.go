package hardwarecontrol

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

// Operation is the persisted record of one mode switch. It is stored before the
// switch starts so a crash or restart leaves a truthful record rather than an
// unexplained half-applied host.
type Operation struct {
	ID         string  `json:"id"`
	Mode       string  `json:"mode"`
	State      string  `json:"state"`
	Phase      string  `json:"phase"`
	StartedAt  int64   `json:"startedAt"`
	FinishedAt *int64  `json:"finishedAt"`
	ErrorCode  *string `json:"errorCode"`
}

// FinishedAtAsFloat exposes the completion timestamp for the legacy JSON shape.
func (o *Operation) FinishedAtAsFloat() *float64 {
	if o.FinishedAt == nil {
		return nil
	}
	value := float64(*o.FinishedAt)
	return &value
}

// Pending reports whether a switch is still running.
func (o *Operation) Pending() bool { return o != nil && o.State == "pending" }

// Message converts the record into the contract message.
func (o *Operation) Message() *controlv1.Operation {
	if o == nil {
		return nil
	}
	message := &controlv1.Operation{
		Id:        o.ID,
		Mode:      LegacyMode(Mode(o.Mode)),
		ModeId:    o.Mode,
		State:     stateValue(o.State),
		Phase:     o.Phase,
		ErrorCode: deref(o.ErrorCode),
	}
	if o.StartedAt != 0 {
		started := float64(o.StartedAt)
		message.StartedAt = &started
	}
	if o.FinishedAt != nil {
		finished := float64(*o.FinishedAt)
		message.FinishedAt = &finished
	}
	return message
}

func deref(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func stateValue(name string) controlv1.OperationState {
	if number, ok := stateNames[name]; ok {
		return number
	}
	return controlv1.OperationState_OPERATION_STATE_UNSPECIFIED
}

// Mode is the contract spelling of one workload profile: a short string id
// the hub selects by and the catalog reports. Modes are an open set; the
// registry below is the only place ids, labels and roles meet.
type Mode string

const (
	ModeStrata        Mode = "strata"
	ModeTensorFold    Mode = "tensorfold"
	ModeBasalt        Mode = "basalt"
	ModeBasaltComfyUI Mode = "basalt-comfyui"
	ModeGLM           Mode = "glm"
	ModeDSV41         Mode = "dsv41"
	ModeDSV411214     Mode = "dsv41-1214"
)

// LegacyMode preserves the original v1 enum for peers without a catalog.
func LegacyMode(mode Mode) controlv1.HardwareMode {
	switch mode {
	case ModeStrata:
		return controlv1.HardwareMode_HARDWARE_MODE_STRATA_EXCLUSIVE
	case ModeGLM:
		return controlv1.HardwareMode_HARDWARE_MODE_MINER_GLM
	case ModeDSV41:
		return controlv1.HardwareMode_HARDWARE_MODE_MINER_DSV41
	case ModeTensorFold:
		return controlv1.HardwareMode_HARDWARE_MODE_TENSORFOLD_EXCLUSIVE
	default:
		return controlv1.HardwareMode_HARDWARE_MODE_UNSPECIFIED
	}
}

func RequestedMode(req *controlv1.SetModeRequest) Mode {
	if id := Mode(req.GetModeId()); id != "" {
		if req.GetMode() != 0 && LegacyMode(id) != req.GetMode() {
			return ""
		}
		return id
	}
	if req.GetMode() != 0 {
		for _, spec := range ModeRegistry {
			if LegacyMode(spec.ID) == req.GetMode() {
				return spec.ID
			}
		}
	}
	return ""
}

// ModeSpec is one selectable mode: its id, display label, owning role and the
// compat profile that serves it.
type ModeSpec struct {
	ID            Mode
	Label         string
	Role          controlv1.ControllerRole
	CompatProfile string
}

// ModeRegistry lists every mode the fleet knew at build time. It is the
// fallback when the client has no modes file yet and the label source for ids
// a stale record still carries; the live catalog comes from the modes file.
var ModeRegistry = []ModeSpec{
	{ModeBasaltComfyUI, "Hybrid", controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA, "basalt"},
	{ModeBasalt, "Basalt", controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA, "basalt"},
	{ModeTensorFold, "TensorFold", controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA, "tensorfold-qwen38"},
	{ModeStrata, "Strata", controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA, "strata"},
	{ModeGLM, "GLM 5.3", controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD, "tensorfold-glm"},
	{ModeDSV41, "DS 4.1f 1017", controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD, "tensorfold-dsv41"},
	{ModeDSV411214, "DS 4.1f 1214", controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD, "tensorfold-dsv41"},
}

// ModeLabel returns the display label for one mode, or the id itself when the
// mode is unknown so a stale record still renders.
func ModeLabel(mode Mode) string {
	for _, spec := range ModeRegistry {
		if spec.ID == mode {
			return spec.Label
		}
	}
	return string(mode)
}

// CompatProfileOf returns the compat profile that serves one mode.
func CompatProfileOf(mode string) (string, bool) {
	for _, spec := range ModeRegistry {
		if spec.ID == Mode(mode) {
			return spec.CompatProfile, true
		}
	}
	return "", false
}

// modeValid rejects ids no registry entry declares, which is how an older
// agent's state file id is dropped instead of served.
func modeValid(mode Mode) bool {
	for _, spec := range ModeRegistry {
		if spec.ID == mode {
			return true
		}
	}
	return false
}

var stateNames = map[string]controlv1.OperationState{
	"pending":  controlv1.OperationState_OPERATION_STATE_PENDING,
	"complete": controlv1.OperationState_OPERATION_STATE_COMPLETE,
	"failed":   controlv1.OperationState_OPERATION_STATE_FAILED,
}

// nowMillis is indirected so tests control timestamps.
var nowMillis = func() int64 { return time.Now().UnixMilli() }

// newOperationID returns a random identifier in the canonical UUID form the
// previous agent used, so existing operator notes and records keep matching.
func newOperationID() string {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err != nil {
		return fmt.Sprintf("op-%d", nowMillis())
	}
	buffer[6] = (buffer[6] & 0x0f) | 0x40 // version 4
	buffer[8] = (buffer[8] & 0x3f) | 0x80 // variant 10
	encoded := hex.EncodeToString(buffer)
	return strings.Join([]string{encoded[0:8], encoded[8:12], encoded[12:16], encoded[16:20], encoded[20:32]}, "-")
}

// LoadOperation reads the persisted record, or nil when none exists.
func (c *Controller) LoadOperation() *Operation {
	data, err := os.ReadFile(c.StateFile)
	if err != nil {
		return nil
	}
	var operation Operation
	if err := json.Unmarshal(data, &operation); err != nil {
		return nil
	}
	return &operation
}

// saveOperation writes the record durably with owner-only permissions.
func (c *Controller) saveOperation(operation *Operation) error {
	if err := os.MkdirAll(filepath.Dir(c.StateFile), 0o700); err != nil {
		return fail(CodeCommandFailed)
	}
	encoded, err := json.Marshal(operation)
	if err != nil {
		return fail(CodeCommandFailed)
	}
	encoded = append(encoded, '\n')
	temporary := c.StateFile + ".tmp"
	handle, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		return fail(CodeCommandFailed)
	}
	if _, err := handle.Write(encoded); err != nil {
		handle.Close()
		os.Remove(temporary)
		return fail(CodeCommandFailed)
	}
	if err := handle.Sync(); err != nil {
		handle.Close()
		os.Remove(temporary)
		return fail(CodeCommandFailed)
	}
	if err := handle.Close(); err != nil {
		os.Remove(temporary)
		return fail(CodeCommandFailed)
	}
	if err := os.Chmod(temporary, 0o600); err != nil {
		os.Remove(temporary)
		return fail(CodeCommandFailed)
	}
	if err := os.Rename(temporary, c.StateFile); err != nil {
		os.Remove(temporary)
		return fail(CodeCommandFailed)
	}
	return nil
}

// SetMode begins a switch, returning the record. ErrAlreadyActive reports the
// requested profile is already running, which the caller answers without
// starting an operation.
func (c *Controller) SetMode(ctx context.Context, mode Mode) (*Operation, bool, error) {
	name := string(mode)
	if name == "" || !c.accepts(mode) {
		return nil, false, fail(CodeModeInvalid)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.LoadOperation().Pending() {
		return nil, false, fail(CodeOperationPending)
	}
	observed, err := c.Observed(ctx)
	if err != nil {
		return nil, false, err
	}
	if observed.GetClassification() == controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE && observed.GetModeId() == string(mode) {
		return &Operation{
			ID: "", Mode: name, State: "complete", Phase: "already-active",
			StartedAt: nowMillis(), ErrorCode: nil,
		}, true, nil
	}
	operation := &Operation{
		ID: newOperationID(), Mode: name, State: "pending", Phase: "queued",
		StartedAt: nowMillis(), ErrorCode: nil,
	}
	if err := c.saveOperation(operation); err != nil {
		return nil, false, err
	}
	go c.finish(operation, mode)
	// finish mutates the recorded operation as it progresses; the accepted
	// reply must be the stable queued snapshot, not a live pointer the
	// background goroutine can already have advanced to applying.
	accepted := *operation
	return &accepted, false, nil
}

func (c *Controller) accepts(mode Mode) bool {
	for _, allowed := range c.Modes() {
		if allowed == mode {
			return true
		}
	}
	return false
}

// Recover finishes an operation left pending by a restart. The previous process
// died mid-switch, so the record is closed honestly and the saved host state,
// when present, is restored.
func (c *Controller) Recover() {
	c.mu.Lock()
	defer c.mu.Unlock()
	operation := c.LoadOperation()
	if !operation.Pending() {
		return
	}
	rollbackFailed := false
	if c.Role == controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA {
		if previous := c.readBackup(); previous != nil {
			if err := c.rollbackStrata(context.Background(), previous); err != nil {
				rollbackFailed = true
			}
		}
	}
	finished := nowMillis()
	operation.FinishedAt = &finished
	if rollbackFailed {
		operation.Phase = "rollback-failed"
		code := CodeRollbackFailed
		operation.ErrorCode = &code
	} else {
		operation.Phase = "interrupted"
		code := CodeAgentRestarted
		operation.ErrorCode = &code
	}
	operation.State = "failed"
	_ = c.saveOperation(operation)
	c.clearBackup()
}

func (c *Controller) backupPath() string {
	return c.StrataConfig + ".mode-control-backup"
}

type hostState struct {
	Config       []byte `json:"config"`
	BasaltConfig []byte `json:"basaltConfig,omitempty"`
	ComfyUI      bool   `json:"comfyui"`
	TensorFold   bool   `json:"tensorfold,omitempty"`
	Basalt       bool   `json:"basalt,omitempty"`
	BreezeTTS    *bool  `json:"breezeTts,omitempty"`
}

func (c *Controller) saveBackup(state *hostState) error {
	encoded, err := json.Marshal(state)
	if err != nil {
		return fail(CodeCommandFailed)
	}
	temporary := c.backupPath() + fmt.Sprintf(".tmp.%d", os.Getpid())
	handle, err := os.OpenFile(temporary, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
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
	if err := os.Rename(temporary, c.backupPath()); err != nil {
		return fail(CodeCommandFailed)
	}
	return nil
}

func (c *Controller) readBackup() *hostState {
	data, err := os.ReadFile(c.backupPath())
	if err != nil {
		return nil
	}
	var state hostState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil
	}
	if len(state.Config) == 0 {
		return nil
	}
	return &state
}

func (c *Controller) clearBackup() { _ = os.Remove(c.backupPath()) }
