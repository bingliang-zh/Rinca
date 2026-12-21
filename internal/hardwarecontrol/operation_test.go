package hardwarecontrol

import (
	"context"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

// The record is what makes an interrupted switch visible after a restart, so it
// has to be on disk durably, readable only by the account, and with the keys the
// Hub and the previous agent used.
func TestOperationRecordPersistsPrivatelyWithContractKeys(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.set(true, false, false)
	h.basaltActive = true
	// The host reads as the hybrid while ComfyUI runs, so the request is a
	// real switch rather than an already-active answer.
	h.mu.Lock()
	h.comfyRunning = true
	h.mu.Unlock()
	record, alreadyActive, err := h.controller.SetMode(context.Background(),
		ModeBasalt)
	if err != nil || alreadyActive {
		t.Fatalf("SetMode = %v/%v", alreadyActive, err)
	}
	encoded, err := os.ReadFile(h.controller.StateFile)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(h.controller.StateFile)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("state mode = %v, want 0600", info.Mode().Perm())
	}
	var stored map[string]any
	if err := json.Unmarshal(encoded, &stored); err != nil {
		t.Fatalf("the record must stay valid JSON: %v", err)
	}
	for _, key := range []string{"id", "mode", "state", "phase", "startedAt", "finishedAt", "errorCode"} {
		if _, ok := stored[key]; !ok {
			t.Errorf("stored record is missing %q: %s", key, encoded)
		}
	}
	if stored["finishedAt"] != nil || stored["errorCode"] != nil {
		t.Errorf("a running record must carry explicit nulls: %s", encoded)
	}
	// Operators quote this id across notes and history, so it keeps the shape
	// the previous agent produced.
	if dashes := strings.Count(record.ID, "-"); len(record.ID) != 36 || dashes != 4 {
		t.Errorf("id = %q, want the canonical UUID form the operator notes use", record.ID)
	}
	// The switch finishes in the background and rewrites the record once more;
	// waiting for it keeps the temporary-file check off its write window.
	if finished := h.finishedRecord(t); finished.State != "complete" {
		t.Fatalf("finished record = %+v, want complete", finished)
	}
	if _, err := os.Stat(h.controller.StateFile + ".tmp"); !os.IsNotExist(err) {
		t.Errorf("temporary entry left behind: %v", err)
	}
}

// A pending record with no saved host state means the switch was interrupted;
// the truth has to be recorded rather than left pending forever.
func TestRecoverClosesAnInterruptedOperation(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD)
	pending := &Operation{ID: "op-1", Mode: "glm", State: "pending", Phase: "applying", StartedAt: 1}
	if err := h.controller.saveOperation(pending); err != nil {
		t.Fatal(err)
	}
	h.controller.Recover()

	recovered := h.controller.LoadOperation()
	if recovered.Message().GetState() != controlv1.OperationState_OPERATION_STATE_FAILED ||
		recovered.Phase != "interrupted" || deref(recovered.ErrorCode) != CodeAgentRestarted ||
		recovered.FinishedAt == nil {
		t.Errorf("recovered = %+v, want failed/interrupted/%s", recovered, CodeAgentRestarted)
	}
	if len(h.log()) != 0 {
		t.Errorf("Recover must not touch a Spark host: %v", h.log())
	}
	// A second start must not repeat the recovery.
	before := len(h.log())
	h.controller.Recover()
	if recovered2 := h.controller.LoadOperation(); deref(recovered2.ErrorCode) != CodeAgentRestarted ||
		len(h.log()) != before {
		t.Errorf("second Recover = %+v/%v", recovered2, h.log())
	}
}

// On Rebecca a pending record plus a saved host state means the previous process
// died mid-switch, so the host itself is put back before the record closes.
func TestRecoverRollsBackTheSavedHostState(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeConfig(StrataExclusiveReserveMiB)
	h.set(true, true, true)
	backup := &hostState{Config: configFileAt(StrataExclusiveReserveMiB), ComfyUI: true}
	if err := h.controller.saveBackup(backup); err != nil {
		t.Fatal(err)
	}
	pending := &Operation{ID: "op-2", Mode: "strata", State: "pending", Phase: "applying", StartedAt: 1}
	if err := h.controller.saveOperation(pending); err != nil {
		t.Fatal(err)
	}
	h.controller.Recover()

	recovered := h.controller.LoadOperation()
	if recovered.Message().GetState() != controlv1.OperationState_OPERATION_STATE_FAILED ||
		deref(recovered.ErrorCode) != CodeAgentRestarted {
		t.Errorf("recovered = %+v, want the interrupted record", recovered)
	}
	if value, ok := h.controller.Reserve(); !ok || value != StrataExclusiveReserveMiB {
		t.Errorf("reserve = %v (present=%v), want the backup value %d",
			value, ok, StrataExclusiveReserveMiB)
	}
	assertCommandOrder(t, h.log(), []string{"systemctl --user restart", "docker start comfyui"})
	if h.controller.readBackup() != nil {
		t.Error("the backup must be cleared once recovery has used it")
	}
}

// configFileAt is a launch config carrying one reserve value.
func configFileAt(reserveMiB uint32) []byte {
	return []byte(`{"args":["--vram-reserve-mib","` + strconv.FormatUint(uint64(reserveMiB), 10) + `"]}`)
}

// The persisted spelling, the contract value, and the contract message must
// agree, otherwise one route would report a different profile than the other.
func TestModeNamesAndMessagesAgree(t *testing.T) {
	cases := map[string]Mode{
		"strata":         ModeStrata,
		"basalt-comfyui": ModeBasaltComfyUI,
		"glm":            ModeGLM,
		"dsv41":          ModeDSV41,
	}
	for name, mode := range cases {
		if string(mode) != name {
			t.Errorf("%s = %q, want the persisted spelling", name, string(mode))
		}
		if !modeValid(mode) {
			t.Errorf("%s must be a valid registry id", name)
		}
	}

	finished := int64(2)
	record := &Operation{ID: "op-3", Mode: "glm", State: "failed", Phase: "rollback-failed",
		StartedAt: 1, FinishedAt: &finished, ErrorCode: ptrString(CodeRollbackFailed)}
	message := record.Message()
	if message.GetState() != controlv1.OperationState_OPERATION_STATE_FAILED ||
		message.GetModeId() != string(ModeGLM) ||
		message.GetErrorCode() != CodeRollbackFailed || message.GetPhase() != "rollback-failed" {
		t.Errorf("message = %v", message)
	}
	if message.StartedAt == nil || message.FinishedAt == nil {
		t.Error("both timestamps must survive into the contract message")
	}
	if got := *message.StartedAt; got != 1 {
		t.Errorf("startedAt = %v, want 1", got)
	}
}

func ptrString(value string) *string { return &value }

// A record left pending by a previous process must block a new switch until
// Recover closes it, and a completed record must not.
func TestPendingRecordBlocksUntilClosed(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeConfig(StrataExclusiveReserveMiB)
	h.set(true, false, false)
	h.basaltActive = true
	if err := h.controller.saveOperation(&Operation{
		ID: "op-4", Mode: "basalt", State: "pending", Phase: "queued", StartedAt: time.Now().UnixMilli(),
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.controller.SetMode(context.Background(),
		ModeBasalt); CodeOf(err) != CodeOperationPending {
		t.Fatalf("error = %v, want %s", err, CodeOperationPending)
	}
	if err := h.controller.saveOperation(&Operation{
		ID: "op-5", Mode: "basalt", State: "complete", Phase: "verified", StartedAt: 1,
	}); err != nil {
		t.Fatal(err)
	}
	// The pending request above never changed the host, so ComfyUI still runs
	// and the reading is the hybrid; the completed record must not block, and
	// the switch itself is what makes the next reading exclusive.
	h.mu.Lock()
	h.comfyRunning = true
	h.mu.Unlock()
	if _, alreadyActive, err := h.controller.SetMode(context.Background(),
		ModeBasalt); err != nil || alreadyActive {
		t.Errorf("a completed record must not block: %v/%v", alreadyActive, err)
	}
	if record := h.finishedRecord(t); record.State != "complete" {
		t.Errorf("record = %+v, want complete", *record)
	}
}
