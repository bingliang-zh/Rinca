package hardwarecontrol

import (
	"context"
	"os"
	"strings"
	"testing"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

// The modes file is the only place a Rebecca mode is declared, so the tests
// here pin the three behaviors the no-rebuild promise rests on: the catalog
// follows the file, an edit lands without a restart, and a broken edit keeps
// the last good catalog serving.

// A mode that exists only in the modes file must switch end to end: the hub
// never rebuilds, so a new pack is a file entry and nothing else.
func TestModesFileDeclaresModesWithoutABuild(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.set(true, false, false)
	h.basaltActive = true
	if _, _, err := h.controller.SetMode(context.Background(), "basalt-nightly"); err == nil || CodeOf(err) != CodeModeInvalid {
		t.Fatalf("undeclared mode = %v, want %s", err, CodeModeInvalid)
	}

	h.writeModesFile(ConfiguredMode{
		ID: "basalt-nightly", Label: "Basalt Nightly", ServesPack: "models/nightly.basalt",
		ReadyProbe: "inference", CompatProfile: "basalt",
		Stop:  []Step{{Cmd: "true"}},
		Start: []Step{basaltConfigStep("models/nightly.basalt", "nightly"), {Cmd: "systemctl --user restart basalt.service"}},
	})
	record, _, err := h.controller.SetMode(context.Background(), "basalt-nightly")
	if err != nil {
		t.Fatalf("SetMode: %v", err)
	}
	closed := h.finishedRecord(t)
	if closed.State != "complete" || closed.Phase != "verified" {
		t.Fatalf("record = %+v, want verified", *closed)
	}
	if closed.Mode != "basalt-nightly" || closed.ID != record.ID {
		t.Errorf("record = %+v, want the file-declared id and the accepted record id", *closed)
	}
	if got := h.servedBasaltPack(); got != "models/nightly.basalt" {
		t.Errorf("served pack = %q, want %q", got, "models/nightly.basalt")
	}
}

// The catalog is re-read per request: an edit to the file is live without a
// restart, and a retired mode disappears from the offer at the same moment.
func TestModesFileEditTakesEffectWithoutARestart(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	for _, mode := range h.controller.Modes() {
		if mode == ModeStrata {
			t.Errorf("the retired Strata mode must not be offered: %v", h.controller.Modes())
		}
	}
	h.writeModesFile(ConfiguredMode{
		ID: "basalt", Label: "Basalt", ServesPack: BasaltQwenPack,
		ReadyProbe: "inference", CompatProfile: "basalt",
		Stop:  []Step{{Cmd: "true"}},
		Start: []Step{{Cmd: "true"}},
	})
	for _, mode := range h.controller.Modes() {
		if mode != ModeBasalt {
			t.Errorf("catalog = %v, want the file's single entry", h.controller.Modes())
		}
	}
	catalog := h.controller.ModeCatalog()
	if len(catalog) != 1 || catalog[0].GetId() != "basalt" || catalog[0].GetLabel() != "Basalt" {
		t.Errorf("catalog entries = %+v, want the file's label", catalog)
	}
}

// A broken edit must not take control down or silently change the catalog:
// the last good parse keeps serving until the file parses again.
func TestBrokenModesFileKeepsTheLastGoodCatalog(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeModesFile(ConfiguredMode{
		ID: "basalt", Label: "Basalt", ServesPack: BasaltQwenPack,
		Stop: []Step{{Cmd: "true"}}, Start: []Step{{Cmd: "true"}},
	})
	if modes := h.controller.Modes(); len(modes) != 1 {
		t.Fatalf("catalog = %v, want the file's entry", modes)
	}
	if err := os.WriteFile(h.controller.ModesFile, []byte("{not json"), 0o644); err != nil {
		t.Fatal(err)
	}
	if modes := h.controller.Modes(); len(modes) != 1 || modes[0] != ModeBasalt {
		t.Errorf("catalog after a broken edit = %v, want the last good parse", modes)
	}
	// A file that parses but is unusable is treated the same way.
	h.writeModesFile()
	if modes := h.controller.Modes(); len(modes) != 1 || modes[0] != ModeBasalt {
		t.Errorf("catalog after an empty file = %v, want the last good parse", modes)
	}
}

// The observed reading names a pack mode from the host's live Basalt config,
// so a mode that only exists in the file is still what Observed reports.
func TestObservedNamesFileDeclaredPackModes(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeBasaltConfig(BasaltMistralPack)
	h.mu.Lock()
	h.basaltActive = true
	h.mu.Unlock()
	h.set(true, false, false)
	observed, err := h.controller.Observed(context.Background())
	if err != nil {
		t.Fatalf("Observed: %v", err)
	}
	if observed.GetModeId() != "basalt-mistral-5-nano" ||
		observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
		t.Errorf("mode/classification = %v/%v, want basalt-mistral-5-nano/single",
			observed.GetModeId(), observed.GetClassification())
	}
	// With ComfyUI up and no hybrid entry for the pack, the reading is mixed
	// rather than a mode the catalog cannot serve.
	h.mu.Lock()
	h.comfyRunning = true
	h.mu.Unlock()
	observed, err = h.controller.Observed(context.Background())
	if err != nil {
		t.Fatalf("Observed: %v", err)
	}
	if observed.GetModeId() != "" ||
		observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED {
		t.Errorf("mode/classification = %v/%v, want empty/mixed", observed.GetModeId(), observed.GetClassification())
	}
}

// The mode id shape is the contract's; a file entry outside it is refused
// rather than half-registered.
func TestModesFileRejectsContractViolatingIds(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.writeModesFile(ConfiguredMode{
		ID: "Basalt_Upgrade; rm -rf ~", Label: "Evil",
		Stop: []Step{{Cmd: "true"}}, Start: []Step{{Cmd: "true"}},
	})
	if _, _, err := h.controller.SetMode(context.Background(), "Basalt_Upgrade; rm -rf ~"); err == nil || CodeOf(err) != CodeModeInvalid {
		t.Fatalf("SetMode = %v, want %s", err, CodeModeInvalid)
	}
	if modes := h.controller.Modes(); len(modes) != 0 {
		t.Errorf("catalog = %v, want an empty offer for a broken file", modes)
	}
}

// The default catalog keeps the retired Strata mode out of the offer.
func TestStrataIsNoLongerOffered(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	if _, _, err := h.controller.SetMode(context.Background(), ModeStrata); err == nil || CodeOf(err) != CodeModeInvalid {
		t.Fatalf("SetMode(strata) = %v, want %s", err, CodeModeInvalid)
	}
	for _, mode := range h.controller.Modes() {
		if strings.Contains(string(mode), "strata") {
			t.Errorf("catalog offers %v", h.controller.Modes())
		}
	}
}
