package hardwarecontrol

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

// The order of a Basalt pack switch is the whole point of it: ComfyUI stops
// first so the engine gets the whole card, the config names the incoming pack
// before the engine restarts, and the restart happens before the pack is
// verified.
func TestTransitionBasaltPackOrderAndHostEndState(t *testing.T) {
	cases := []struct {
		name         string
		mode         Mode
		wantPack     string
		comfyRunning bool
		wantOrder    []string
		wantReserve  uint32
		wantComfy    bool
	}{
		{"basalt", ModeBasalt, BasaltQwenPack, true,
			[]string{"docker stop --time 20 comfyui",
				"systemctl --user restart basalt.service"},
			legacyCoexistReserveMiB, false},
		{"mistral", Mode("basalt-mistral-5-nano"), BasaltMistralPack, false,
			[]string{"systemctl --user stop tensorfold-qwen38.service",
				"systemctl --user restart basalt.service"},
			legacyCoexistReserveMiB, false},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
			h.writeConfig(legacyCoexistReserveMiB)
			h.set(true, true, testCase.comfyRunning)
			record, alreadyActive, err := h.controller.SetMode(context.Background(), testCase.mode)
			if err != nil || alreadyActive {
				t.Fatalf("SetMode = %v/%v, want an accepted switch", alreadyActive, err)
			}
			closed := h.finishedRecord(t)
			if closed.Message().GetState() != controlv1.OperationState_OPERATION_STATE_COMPLETE {
				t.Fatalf("record = %+v, want complete\ncommands: %v", closed, h.log())
			}
			if closed.Phase != "verified" || closed.ErrorCode != nil || closed.ID != record.ID {
				t.Errorf("record = %+v, want verified with no error code and id %v", closed, record.ID)
			}
			if value, ok := h.controller.Reserve(); !ok || value != testCase.wantReserve {
				t.Errorf("reserve = %v (present=%v), want %d", value, ok, testCase.wantReserve)
			}
			if running := h.running(); running != testCase.wantComfy {
				t.Errorf("container running = %v, want %v", running, testCase.wantComfy)
			}
			assertCommandOrder(t, h.log(), testCase.wantOrder)
			// The pack the restarted engine reads decides what it serves, so
			// the config must already name the incoming pack at restart time.
			if got := h.servedBasaltPack(); got != testCase.wantPack {
				t.Errorf("served pack = %q, want %q", got, testCase.wantPack)
			}
			if _, err := os.Stat(h.controller.StrataConfig + ".mode-control-backup"); !os.IsNotExist(err) {
				t.Errorf("the backup must be cleared once the switch ends: %v", err)
			}
		})
	}
}

// running reports the container state the fake host ended in.
func (h *host) running() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.comfyRunning
}

// assertCommandOrder checks that the listed actions appear, in order, allowing
// unrelated reads between them.
func assertCommandOrder(t *testing.T, log []string, want []string) {
	t.Helper()
	at := 0
	for _, line := range log {
		if at < len(want) && strings.Contains(line, want[at]) {
			at++
		}
	}
	if at != len(want) {
		t.Errorf("commands %v do not contain %v in order", log, want)
	}
}

// A failed switch must leave the host usable: the config and the container state
// go back to what they were, and the record says why without hiding the cause.
func TestFailedBasaltTransitionRollsBackAndRecords(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeConfig(legacyCoexistReserveMiB)
	h.set(true, true, true)
	h.failOnText("systemctl --user restart basalt.service")

	record, _, err := h.controller.SetMode(context.Background(),
		Mode("basalt-mistral-5-nano"))
	if err != nil {
		t.Fatalf("SetMode: %v", err)
	}
	closed := h.finishedRecord(t)
	if closed.Message().GetState() != controlv1.OperationState_OPERATION_STATE_FAILED ||
		closed.Phase != "failed" || deref(closed.ErrorCode) != CodeCommandFailed {
		t.Errorf("record = %+v, want failed/%s", closed, CodeCommandFailed)
	}
	if closed.ID != record.ID {
		t.Errorf("record id = %v, want the id the caller received (%v)", closed.ID, record.ID)
	}
	if value, ok := h.controller.Reserve(); !ok || value != legacyCoexistReserveMiB {
		t.Errorf("reserve after rollback = %v (present=%v), want %d", value, ok, legacyCoexistReserveMiB)
	}
	// ComfyUI was running before the switch, so the rollback puts it back.
	if !h.running() {
		t.Error("the rollback must restart a container that was running before the switch")
	}
	assertCommandOrder(t, h.log(), []string{"docker stop",
		"systemctl --user restart basalt.service", "docker start comfyui"})
	// The rollback restored the Basalt config, so the next start reads the
	// pack the host was serving before the failed switch.
	if got := h.servedBasaltPack(); got != BasaltQwenPack {
		t.Errorf("served pack after rollback = %q, want %q", got, BasaltQwenPack)
	}
	if _, err := os.Stat(h.controller.StrataConfig + ".mode-control-backup"); !os.IsNotExist(err) {
		t.Errorf("the backup must be cleared after the rollback: %v", err)
	}
}

// The recorded host state is the only way back after a crash, so it has to be
// written before the first destructive action.
func TestStrataBackupIsWrittenBeforeTheFirstChange(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.set(true, true, true)
	if err := h.controller.saveBackup(&hostState{Config: []byte(`{"args":[]}`), ComfyUI: true}); err != nil {
		t.Fatal(err)
	}
	backup := h.controller.readBackup()
	if backup == nil || !backup.ComfyUI || string(backup.Config) != `{"args":[]}` {
		t.Fatalf("backup round-trip = %+v", backup)
	}
	info, err := os.Stat(h.controller.StrataConfig + ".mode-control-backup")
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("backup mode = %v, want 0600", info.Mode().Perm())
	}
	leftovers, _ := filepath.Glob(h.controller.backupPath() + "*tmp*")
	if len(leftovers) != 0 {
		t.Errorf("temporary files left behind: %v", leftovers)
	}
}

// A Spark switch starts one fixed unit through sudo and verifies it, with no
// container or config side effects. The replaced profile must be stopped and
// verified inactive before the incoming profile starts, because that is what
// frees the memory its preflight requires.
func TestTransitionSparkStartsOnlyTheSelectedUnit(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD)
	h.spark["tensorfold-glm53.service"] = true
	profiles := make(chan string, 1)
	h.controller.CompatProfileNotifier = func(profile string) error {
		profiles <- profile
		return nil
	}

	record, _, err := h.controller.SetMode(context.Background(),
		ModeDSV41)
	if err != nil {
		t.Fatalf("SetMode: %v", err)
	}
	closed := h.finishedRecord(t)
	if closed.Message().GetState() != controlv1.OperationState_OPERATION_STATE_COMPLETE {
		t.Fatalf("record = %+v, want complete\ncommands: %v", closed, h.log())
	}
	assertCommandOrder(t, h.log(), []string{
		"sudo -n /usr/bin/systemctl disable --now tensorfold-glm53.service",
		"sudo -n /usr/bin/systemctl enable --now tensorfold-dsv41.service",
	})
	for _, line := range h.log() {
		if strings.Contains(line, "docker") || strings.Contains(line, "enable --now tensorfold-glm53") {
			t.Errorf("unexpected command: %s", line)
		}
	}
	select {
	case profile := <-profiles:
		if profile != "tensorfold-dsv41" {
			t.Errorf("notified profile = %q", profile)
		}
	default:
		t.Error("successful Spark switch did not update in-process compat")
	}
	if closed.Mode != "dsv41" || closed.ID != record.ID || closed.FinishedAt == nil {
		t.Errorf("record = %+v, want miner-dsv41 with the accepted id and a finish time", closed)
	}
}

// A failed Spark switch must not leave the host enabled on nothing: the profile
// that was retired for the switch is enabled again, even though it stays stopped
// until a person or the next switch starts it.
func TestFailedSparkSwitchReEnablesTheRetiredProfile(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD)
	h.spark["tensorfold-glm53.service"] = true
	h.failOnText("enable --now tensorfold-dsv41.service")

	if _, _, err := h.controller.SetMode(context.Background(),
		ModeDSV41); err != nil {
		t.Fatalf("SetMode: %v", err)
	}
	closed := h.finishedRecord(t)
	if closed.Message().GetState() != controlv1.OperationState_OPERATION_STATE_FAILED {
		t.Fatalf("record = %+v, want failed\ncommands: %v", closed, h.log())
	}
	assertCommandOrder(t, h.log(), []string{
		"sudo -n /usr/bin/systemctl disable --now tensorfold-glm53.service",
		"sudo -n /usr/bin/systemctl enable tensorfold-glm53.service",
	})
}

func TestRebeccaBreezeFollowsHybridAndRollback(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.controller.ManageBreezeTTS = true
	h.set(true, false, true)
	h.basaltActive = true
	ctx := context.Background()
	h.controller.ReconcileBreezeOnStartup(ctx)
	if !h.breezeActive {
		t.Fatal("ready Hybrid must start Breeze on startup")
	}
	h.failOnText("scripts/prepare.sh")
	mode := ModeTensorFold
	if _, _, err := h.controller.SetMode(ctx, mode); err != nil {
		t.Fatal(err)
	}
	if record := h.finishedRecord(t); record.Phase != "failed" {
		t.Fatalf("operation = %+v, want failed with successful rollback", record)
	}
	assertCommandOrder(t, h.log(), []string{
		"stop breeze-tts.service", "scripts/prepare.sh",
		"systemctl --user restart basalt.service", "docker start comfyui", "start breeze-tts.service"})
	observed, err := h.controller.Observed(ctx)
	if err != nil || observed.GetModeId() != string(ModeBasaltComfyUI) {
		t.Fatalf("Hybrid not restored: %v, %v", observed, err)
	}
}

// The Basalt hybrid serves the qwen pack: the modes file points the config at
// it before the restart, Strata is stopped for the shared upstream port, and
// only then does ComfyUI start holding memory. The Strata config and its
// reserve are never touched.
func TestTransitionBasaltHybridServesTheQwenPack(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.set(true, true, false)
	if _, _, err := h.controller.SetMode(context.Background(), ModeBasaltComfyUI); err != nil {
		t.Fatal(err)
	}
	if record := h.finishedRecord(t); record.Phase != "verified" {
		t.Fatalf("operation = %+v, want verified", record)
	}
	assertCommandOrder(t, h.log(), []string{
		"systemctl --user stop strata.service",
		"systemctl --user restart basalt.service",
		"docker start comfyui"})
	if got := h.servedBasaltPack(); got != BasaltQwenPack {
		t.Errorf("served pack = %q, want %q", got, BasaltQwenPack)
	}
	if value, ok := h.controller.Reserve(); !ok || value != legacyCoexistReserveMiB {
		t.Errorf("reserve = %v (present=%v), want the strata config untouched", value, ok)
	}
}

func TestRebeccaBreezeStartsOnHybridAndStopsOnExclusive(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.controller.ManageBreezeTTS = true
	h.writeConfig(StrataExclusiveReserveMiB)
	h.set(true, false, false)
	h.basaltActive = true
	for _, mode := range []Mode{
		ModeBasaltComfyUI,
		ModeBasalt,
	} {
		if _, _, err := h.controller.SetMode(context.Background(), mode); err != nil {
			t.Fatal(err)
		}
		if record := h.finishedRecord(t); record.Phase != "verified" {
			t.Fatalf("operation = %+v, want verified", record)
		}
	}
	assertCommandOrder(t, h.log(), []string{"docker start comfyui", "start breeze-tts.service", "stop breeze-tts.service", "docker stop", "restart basalt.service"})
}
