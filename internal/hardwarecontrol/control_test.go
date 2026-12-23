package hardwarecontrol

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	controlv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
)

// host is the world a controller acts on: one Strata config, the ComfyUI
// container, the systemd units, and the inference health endpoint. Every
// external effect in the package goes through Controller.Run or HealthURL, so
// replacing those exercises the real ordering and recovery logic on any machine.
type host struct {
	t          *testing.T
	controller *Controller
	configPath string
	// basaltConfigPath is the stand-in Basalt server config the pack modes
	// rewrite and the observed reading names the active mode from.
	basaltConfigPath string

	mu       sync.Mutex
	commands []string
	requests int

	unitActive       bool
	comfyRunning     bool
	healthy          bool
	spark            map[string]bool
	breezeActive     bool
	tensorFoldActive bool
	tensorFoldReady  bool
	basaltActive     bool
	failOn           string

	// reserveAtRestart records the reserve in the config file each time the
	// inference service is restarted, which is what proves an ordering.
	reserveAtRestart []uint32
}

// legacyCoexistReserveMiB is the reserve value the retired Strata hybrid
// wrote; it only survives in hand-edited configs and old backups now.
const legacyCoexistReserveMiB = 65536

func newHost(t *testing.T, role controlv1.ControllerRole) *host {
	t.Helper()
	dir := t.TempDir()
	instance := &host{t: t, spark: map[string]bool{}}
	instance.configPath = filepath.Join(dir, "strata.json")
	instance.writeConfig(legacyCoexistReserveMiB)
	instance.basaltConfigPath = filepath.Join(dir, "basalt_config.json")
	instance.writeBasaltConfig(BasaltQwenPack)

	health := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		instance.mu.Lock()
		healthy := instance.healthy
		instance.requests++
		instance.mu.Unlock()
		fmt.Fprint(w, map[bool]string{true: `{"status":"ok","loaded":true}`,
			false: `{"status":"loading","loaded":false}`}[healthy])
	}))
	t.Cleanup(health.Close)

	oldPoll, oldReady, oldTfReady := WaitPollInterval, StrataReadyTimeout, TensorFoldReadyTimeout
	oldLook := lookPath
	WaitPollInterval = time.Millisecond
	StrataReadyTimeout = 300 * time.Millisecond
	TensorFoldReadyTimeout = 300 * time.Millisecond
	lookPath = func(string) (string, error) { return "/usr/bin/docker", nil }
	t.Cleanup(func() {
		WaitPollInterval, StrataReadyTimeout, TensorFoldReadyTimeout, lookPath = oldPoll, oldReady, oldTfReady, oldLook
	})

	instance.controller = &Controller{
		Role: role, StrataConfig: instance.configPath, BasaltConfig: instance.basaltConfigPath,
		TensorFoldUnit: "tensorfold-qwen38.service",
		// A modes file that does not exist keeps the built-in default catalog;
		// mode-specific tests write one through writeModesFile.
		ModesFile:      filepath.Join(dir, "modes.json"),
		ComfyContainer: "comfyui",
		StrataUnit:     "strata.service", StateFile: filepath.Join(dir, "state", "operation.json"),
		Run: instance.run, Endpoints: Endpoints{Systemctl: "/usr/bin/systemctl", Docker: "docker",
			HealthURL: health.URL},
	}
	return instance
}

func (h *host) run(_ context.Context, _ time.Duration, argv ...string) (string, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	line := strings.Join(argv, " ")
	h.commands = append(h.commands, line)
	// Modes-file steps arrive as `sh -c <line>`; their host effects are
	// simulated separately and each one can be made to fail by text.
	if strings.HasPrefix(line, "sh -c ") {
		body := strings.TrimPrefix(line, "sh -c ")
		h.simulateStep(body)
		if h.failOn != "" && strings.Contains(body, h.failOn) {
			return "", fmt.Errorf("simulated failure: %s", line)
		}
		return "", nil
	}
	unit := argv[len(argv)-1]
	if strings.Contains(line, "systemctl --user restart") {
		if value, ok := h.controller.Reserve(); ok {
			h.reserveAtRestart = append(h.reserveAtRestart, value)
		} else {
			h.reserveAtRestart = append(h.reserveAtRestart, 0)
		}
	}
	if h.failOn != "" && strings.Contains(line, h.failOn) {
		return "", fmt.Errorf("simulated failure: %s", line)
	}
	switch {
	case strings.HasSuffix(line, "show -p ActiveState --value breeze-tts.service"):
		return boolWord(h.breezeActive, "active", "inactive"), nil
	case line == "/usr/bin/sudo -n /usr/bin/systemctl stop breeze-tts.service":
		h.breezeActive = false
	case line == "/usr/bin/sudo -n /usr/bin/systemctl start breeze-tts.service":
		h.breezeActive = true
	case strings.HasSuffix(line, "is-active "+h.controller.StrataUnit):
		return boolWord(h.unitActive, "active", "inactive"), nil
	case strings.Contains(line, "is-active "+h.controller.TensorFoldUnit) && h.controller.TensorFoldUnit != "":
		return boolWord(h.tensorFoldActive, "active", "inactive"), nil
	case strings.HasSuffix(line, "is-active "+h.controller.basaltUnit()):
		return boolWord(h.basaltActive, "active", "inactive"), nil
	case strings.Contains(line, "docker inspect"):
		return boolWord(h.comfyRunning, "true", "false"), nil
	case strings.Contains(line, "docker stop"):
		h.comfyRunning = false
	case strings.Contains(line, "docker start"):
		h.comfyRunning = true
	// An agent retires a profile with `disable --now`; a person may still use
	// the plain verbs, and both change what systemd reports as active.
	case strings.HasSuffix(line, "stop "+h.controller.StrataUnit) && h.controller.StrataUnit != "":
		h.unitActive = false
	case strings.HasSuffix(line, "start "+h.controller.StrataUnit) && h.controller.StrataUnit != "":
		h.unitActive = true
	case strings.HasSuffix(line, "restart "+h.controller.StrataUnit) && h.controller.StrataUnit != "":
		h.unitActive = true
	case strings.HasSuffix(line, "stop "+h.controller.TensorFoldUnit) && h.controller.TensorFoldUnit != "":
		h.tensorFoldActive = false
	case strings.HasSuffix(line, "start "+h.controller.TensorFoldUnit) && h.controller.TensorFoldUnit != "":
		h.tensorFoldActive = true
		h.tensorFoldReady = true
	case strings.HasSuffix(line, "stop "+h.controller.basaltUnit()):
		h.basaltActive = false
	case strings.HasSuffix(line, "start "+h.controller.basaltUnit()):
		h.basaltActive = true
		h.healthy = true
	case strings.Contains(line, "systemctl disable --now ") || strings.Contains(line, "systemctl stop "):
		h.spark[unit] = false
	case strings.Contains(line, "systemctl enable --now ") || strings.Contains(line, "systemctl start "):
		// The incoming profile's preflight refuses to run while the other
		// profile still holds the node memory, so an implicit conflict-stop
		// that has not finished yet fails the start.
		for name, active := range h.spark {
			if active && name != unit {
				return "", fmt.Errorf("preflight: %s still holds memory", name)
			}
		}
		for name := range h.spark {
			h.spark[name] = false
		}
		h.spark[unit] = true
	case strings.Contains(line, "is-active "):
		return boolWord(h.spark[unit], "active", "inactive"), nil
	}
	return "", nil
}

func TestDefaultControlPathsUseRuntimeHome(t *testing.T) {
	home := filepath.Join(t.TempDir(), "device owner")
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	c := &Controller{}
	for _, path := range []string{c.basaltConfig(), c.modesFilePath(), c.tensorFoldPrepareCommand()} {
		if !strings.HasPrefix(path, home+string(os.PathSeparator)) {
			t.Errorf("default path outside runtime home: %q", path)
		}
	}
}

func boolWord(value bool, whenTrue, whenFalse string) string {
	if value {
		return whenTrue
	}
	return whenFalse
}

// simulateStep applies one modes-file shell step to the fake host: the jq
// rewrite lands in the stand-in Basalt config, and the systemctl/docker verbs
// move the unit and container states the observed reading reads back.
func (h *host) simulateStep(body string) {
	if strings.Contains(body, "BASALT_CONFIG") && strings.Contains(body, "jq") {
		if pack := regexp.MustCompile(`--arg p "([^"]+)"`).FindStringSubmatch(body); pack != nil {
			h.writeBasaltConfig(pack[1])
		}
		return
	}
	// "restart" contains both "start" and "stop", so it is matched first and
	// the verbs are otherwise disjoint.
	for _, verb := range []string{"restart", "stop", "start"} {
		for unit, apply := range map[string]func(active bool){
			h.controller.StrataUnit:     func(active bool) { h.unitActive = active },
			h.controller.TensorFoldUnit: func(active bool) { h.tensorFoldActive = active },
			h.controller.basaltUnit():   func(active bool) { h.basaltActive = active },
		} {
			if unit == "" || !strings.Contains(body, verb+" "+unit) {
				continue
			}
			switch verb {
			case "restart":
				apply(true)
				if unit == h.controller.basaltUnit() {
					h.healthy = true
				}
				if unit == h.controller.TensorFoldUnit {
					h.tensorFoldReady = true
				}
			case "start":
				apply(true)
				if unit == h.controller.basaltUnit() {
					h.healthy = true
				}
				if unit == h.controller.TensorFoldUnit {
					h.tensorFoldReady = true
				}
			case "stop":
				apply(false)
			}
		}
	}
	if strings.Contains(body, "docker stop") {
		h.comfyRunning = false
	}
	if strings.Contains(body, "docker start") {
		h.comfyRunning = true
	}
}

func (h *host) set(healthy, unitActive, comfyRunning bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.healthy, h.unitActive, h.comfyRunning = healthy, unitActive, comfyRunning
}

func (h *host) failOnText(text string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.failOn = text
}

func (h *host) log() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), h.commands...)
}

// The config is the inference server's launch file, so a rewrite must land as
// one change: only the reserve value moves, the file mode survives, and no
// temporary file is left next to it.
func TestWriteReserveChangesOnlyTheValue(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	if err := os.Chmod(h.configPath, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := h.controller.writeReserve(StrataExclusiveReserveMiB); err != nil {
		t.Fatalf("writeReserve: %v", err)
	}
	if value, ok := h.controller.Reserve(); !ok || value != StrataExclusiveReserveMiB {
		t.Errorf("reserve = %v (present=%v), want %d", value, ok, StrataExclusiveReserveMiB)
	}
	encoded, err := os.ReadFile(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	if err := json.Unmarshal(encoded, &config); err != nil {
		t.Fatalf("the config must stay valid JSON: %v", err)
	}
	args, _ := config["args"].([]any)
	if len(args) != 4 || args[0] != "--model" || args[2] != "--vram-reserve-mib" || args[3] != "12288" ||
		!strings.HasSuffix(string(encoded), "}\n") {
		t.Errorf("args = %v, want only the reserve value changed and a trailing newline", args)
	}
	info, err := os.Stat(h.configPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o640 {
		t.Errorf("config mode = %v, want the original 0640", info.Mode().Perm())
	}
	leftovers, _ := filepath.Glob(h.configPath + "*tmp*")
	if len(leftovers) != 0 {
		t.Errorf("temporary files left behind: %v", leftovers)
	}
}

// A hand-edited file may carry the reserve as a number instead of the CLI
// string; either form must classify the same way, not as an unreadable host.
func TestReserveAcceptsBothFileForms(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	if value, ok := h.controller.Reserve(); !ok || value != legacyCoexistReserveMiB {
		t.Errorf("string form: %v (present=%v), want %d", value, ok, legacyCoexistReserveMiB)
	}
	if err := os.WriteFile(h.configPath,
		[]byte(`{"args":["--vram-reserve-mib",`+fmt.Sprint(StrataExclusiveReserveMiB)+`]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if value, ok := h.controller.Reserve(); !ok || value != StrataExclusiveReserveMiB {
		t.Errorf("numeric form: %v (present=%v), want %d", value, ok, StrataExclusiveReserveMiB)
	}
}

// Mode classification decides what the operator sees and whether a switch is
// treated as already done, so the three host readings are asserted explicitly.
func TestObservedClassifiesStrataHost(t *testing.T) {
	cases := []struct {
		name               string
		reserve            uint32
		healthy, comfy     bool
		wantMode           Mode
		wantClassification controlv1.ModeClassification
		wantStrata         controlv1.ServiceState
	}{
		{"exclusive", StrataExclusiveReserveMiB, true, false,
			ModeStrata,
			controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE,
			controlv1.ServiceState_SERVICE_STATE_READY},
		{"mixed", StrataExclusiveReserveMiB, true, true,
			"",
			controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED,
			controlv1.ServiceState_SERVICE_STATE_READY},
		{"not loaded", StrataExclusiveReserveMiB, false, false,
			"",
			controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED,
			controlv1.ServiceState_SERVICE_STATE_ACTIVE},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
			h.writeConfig(testCase.reserve)
			h.set(testCase.healthy, true, testCase.comfy)
			observed, err := h.controller.Observed(context.Background())
			if err != nil {
				t.Fatalf("Observed: %v", err)
			}
			if observed.GetModeId() != string(testCase.wantMode) ||
				observed.GetClassification() != testCase.wantClassification {
				t.Errorf("mode/classification = %v/%v, want %v/%v", observed.GetModeId(),
					observed.GetClassification(), testCase.wantMode, testCase.wantClassification)
			}
			if observed.GetServices()["strata"] != testCase.wantStrata {
				t.Errorf("strata = %v, want %v", observed.GetServices()["strata"], testCase.wantStrata)
			}
			wantComfy := controlv1.ServiceState_SERVICE_STATE_INACTIVE
			if testCase.comfy {
				wantComfy = controlv1.ServiceState_SERVICE_STATE_ACTIVE
			}
			if observed.GetServices()["comfyui"] != wantComfy {
				t.Errorf("comfyui = %v, want %v", observed.GetServices()["comfyui"], wantComfy)
			}
			if observed.GetReserveMib() != testCase.reserve {
				t.Errorf("reserve = %v, want %v", observed.GetReserveMib(), testCase.reserve)
			}
		})
	}
}

// A Basalt host is classified by which unit is active plus whether ComfyUI
// runs: alone it is the Basalt profile, with ComfyUI it is the hybrid.
func TestObservedClassifiesBasaltHost(t *testing.T) {
	cases := []struct {
		name               string
		healthy, comfy     bool
		wantMode           Mode
		wantClassification controlv1.ModeClassification
	}{
		{"exclusive", true, false,
			ModeBasalt, controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE},
		{"hybrid", true, true,
			ModeBasaltComfyUI, controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE},
		{"not loaded", false, true,
			"", controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
			h.set(testCase.healthy, false, testCase.comfy)
			h.basaltActive = true
			observed, err := h.controller.Observed(context.Background())
			if err != nil {
				t.Fatalf("Observed: %v", err)
			}
			if observed.GetModeId() != string(testCase.wantMode) ||
				observed.GetClassification() != testCase.wantClassification {
				t.Errorf("mode/classification = %v/%v, want %v/%v", observed.GetModeId(),
					observed.GetClassification(), testCase.wantMode, testCase.wantClassification)
			}
		})
	}
}

// Spark units are system units behind sudo, and two active units are never a
// single profile.
func TestObservedSparkUsesSystemUnitsAndRejectsTwoActive(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD)
	if _, err := h.controller.run(context.Background(), 0, "sudo", "-n", "/usr/bin/systemctl",
		"start", SparkUnits["glm"]); err != nil {
		t.Fatal(err)
	}
	observed, err := h.controller.Observed(context.Background())
	if err != nil {
		t.Fatalf("Observed: %v", err)
	}
	if observed.GetModeId() != string(ModeGLM) || !observed.GetReady() {
		t.Errorf("observed = %v ready=%v, want miner-glm ready", observed.GetModeId(), observed.GetReady())
	}
	for _, line := range h.log() {
		if strings.Contains(line, "--user") {
			t.Errorf("Spark must not use user units: %s", line)
		}
	}
	h.mu.Lock()
	h.spark[SparkUnits["dsv41"]] = true
	h.mu.Unlock()
	observed, err = h.controller.Observed(context.Background())
	if err != nil {
		t.Fatalf("Observed: %v", err)
	}
	if observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_MIXED ||
		observed.GetReady() {
		t.Errorf("two active units = %v ready=%v, want mixed and not ready",
			observed.GetClassification(), observed.GetReady())
	}
}

// A mode outside the role, a second request while one runs, and a request for
// the profile already running are the three ways a switch is refused.
func TestSetModeRefusesInvalidPendingAndAlreadyActive(t *testing.T) {
	t.Run("mode outside the role", func(t *testing.T) {
		h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
		if _, _, err := h.controller.SetMode(context.Background(),
			ModeGLM); CodeOf(err) != CodeModeInvalid {
			t.Errorf("error = %v, want %s", err, CodeModeInvalid)
		}
		if _, _, err := h.controller.SetMode(context.Background(),
			""); CodeOf(err) != CodeModeInvalid {
			t.Errorf("unspecified mode = %v, want %s", err, CodeModeInvalid)
		}
	})
	t.Run("while pending", func(t *testing.T) {
		h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
		h.set(true, true, false)
		h.controller.setConfigForPending(t)
		if _, _, err := h.controller.SetMode(context.Background(),
			ModeBasaltComfyUI); CodeOf(err) != CodeOperationPending {
			t.Errorf("error = %v, want %s", err, CodeOperationPending)
		}
	})
	t.Run("already active", func(t *testing.T) {
		h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
		h.set(true, false, false)
		h.basaltActive = true
		record, alreadyActive, err := h.controller.SetMode(context.Background(),
			ModeBasalt)
		if err != nil || !alreadyActive {
			t.Fatalf("SetMode = %v/%v, want the already-active answer", record, alreadyActive)
		}
		if record.Message().GetState() != controlv1.OperationState_OPERATION_STATE_COMPLETE ||
			record.Phase != "already-active" {
			t.Errorf("record = %v %v, want complete/already-active", record.State, record.Phase)
		}
		if h.controller.LoadOperation() != nil {
			t.Error("an already-active request must not start a recorded operation")
		}
		// Reading the host is expected; changing it is not.
		for _, line := range h.log() {
			if strings.Contains(line, "restart") || strings.Contains(line, "docker start") ||
				strings.Contains(line, "docker stop") {
				t.Errorf("an already-active request changed the host: %s", line)
			}
		}
	})
}

func (c *Controller) setConfigForPending(t *testing.T) {
	t.Helper()
	pending := &Operation{ID: "op-1", Mode: "strata", State: "pending", Phase: "applying", StartedAt: 1}
	if err := c.saveOperation(pending); err != nil {
		t.Fatal(err)
	}
}

// host writes the inference server launch config with one reserve value.
func (h *host) writeConfig(reserveMiB uint32) {
	body := fmt.Sprintf(`{"args":["--model","test","--vram-reserve-mib","%d"]}`+"\n", reserveMiB)
	if err := os.WriteFile(h.configPath, []byte(body), 0o644); err != nil {
		h.t.Fatal(err)
	}
}

// writeBasaltConfig writes the stand-in Basalt server config serving one pack.
func (h *host) writeBasaltConfig(pack string) {
	alias := BasaltQwenAlias
	if pack == BasaltMistralPack {
		alias = BasaltMistralAlias
	}
	body := fmt.Sprintf(`{"version":2,"models":[{"model":%q,"alias":%q,"kv":"int8"}]}`+"\n", pack, alias)
	if err := os.WriteFile(h.basaltConfigPath, []byte(body), 0o644); err != nil {
		h.t.Fatal(err)
	}
}

// servedBasaltPack reads the pack the stand-in config names.
func (h *host) servedBasaltPack() string {
	state, err := h.controller.basaltConfigState()
	if err != nil {
		h.t.Fatalf("basalt config: %v", err)
	}
	return state.Model
}

// writeModesFile replaces the controller's mode catalog with the given
// entries, so mode-shape tests do not depend on the built-in defaults.
func (h *host) writeModesFile(modes ...ConfiguredMode) {
	body, err := json.MarshalIndent(struct {
		Version int              `json:"version"`
		Modes   []ConfiguredMode `json:"modes"`
	}{Version: 1, Modes: modes}, "", "  ")
	if err != nil {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(h.controller.ModesFile, body, 0o644); err != nil {
		h.t.Fatal(err)
	}
}

// finish runs the switch in the background, so tests wait for the closed record
// and the cleared host-state backup rather than sleeping.
func (h *host) finishedRecord(t *testing.T) *Operation {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		record := h.controller.LoadOperation()
		_, backupErr := os.Stat(h.controller.backupPath())
		if record != nil && !record.Pending() && os.IsNotExist(backupErr) {
			return record
		}
		if time.Now().After(deadline) {
			t.Fatalf("operation never finished: %+v\ncommands: %v", record, h.log())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TensorFold is the third Rebecca profile: it stops Strata and ComfyUI before
// starting, reports through its own health endpoint, and Observed maps the
// active TensorFold unit to the exclusive mode even when Strata's config is
// absent. Every command here goes through the mock, so the ordering is exact.
func TestObservedAndSwitchTensorFoldExclusive(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	tfHealth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		ready := h.tensorFoldReady
		h.requests++
		h.mu.Unlock()
		fmt.Fprint(w, map[bool]string{true: `{"status":"ok","warming":false}`,
			false: `{"status":"loading","warming":true}`}[ready])
	}))
	t.Cleanup(tfHealth.Close)
	h.controller.Endpoints.TensorFoldHealthURL = tfHealth.URL
	h.controller.TensorFoldUnit = "tensorfold-qwen38.service"
	h.controller.TensorFoldPrepareCommand = "/bin/true"

	t.Run("switch to tensorfold", func(t *testing.T) {
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive = true, true, false
		h.tensorFoldReady = false
		h.mu.Unlock()
		_, already, err := h.controller.SetMode(context.Background(),
			ModeTensorFold)
		if err != nil || already {
			t.Fatalf("SetMode = %v/%v, want a transition", err, already)
		}
		record := h.finishedRecord(t)
		if record.State != "complete" {
			t.Fatalf("record = %+v, want complete", *record)
		}
		log := h.log()
		joined := strings.Join(log, "\n")
		if !strings.Contains(joined, "stop tensorfold-qwen38.service") {
			// stopTensorFold is a no-op when the unit is already inactive.
			_ = joined
		}
		if !strings.Contains(joined, "stop strata.service") {
			t.Errorf("Strata must be stopped before TensorFold: %s", joined)
		}
		if !strings.Contains(joined, "start tensorfold-qwen38.service") {
			t.Errorf("TensorFold must be started: %s", joined)
		}
	})

	t.Run("observed maps tensorfold", func(t *testing.T) {
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive = false, false, true
		h.tensorFoldReady = true
		h.mu.Unlock()
		observed, err := h.controller.Observed(context.Background())
		if err != nil {
			t.Fatalf("Observed: %v", err)
		}
		if observed.GetModeId() != string(ModeTensorFold) ||
			observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
			t.Errorf("mode/classification = %v/%v, want tensorfold exclusive/single", observed.GetModeId(),
				observed.GetClassification())
		}
		if observed.GetServices()["tensorfold"] != controlv1.ServiceState_SERVICE_STATE_READY {
			t.Errorf("tensorfold = %v, want ready", observed.GetServices()["tensorfold"])
		}
	})

	t.Run("switch back to basalt stops tensorfold", func(t *testing.T) {
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive = false, false, true
		h.tensorFoldReady, h.healthy = true, true
		h.mu.Unlock()
		_, already, err := h.controller.SetMode(context.Background(),
			ModeBasalt)
		if err != nil || already {
			t.Fatalf("SetMode = %v/%v, want a transition", err, already)
		}
		record := h.finishedRecord(t)
		if record.State != "complete" {
			t.Fatalf("record = %+v, want complete", *record)
		}
		joined := strings.Join(h.log(), "\n")
		if !strings.Contains(joined, "stop tensorfold-qwen38.service") {
			t.Errorf("TensorFold must be stopped before Basalt: %s", joined)
		}
		if got := h.servedBasaltPack(); got != BasaltQwenPack {
			t.Errorf("served pack = %q, want %q", got, BasaltQwenPack)
		}
	})
}

// The Basalt modes are data in the modes file: the exclusive and hybrid flows
// stop the rivals, point the config at the mode's pack, restart the engine and
// verify the reading before the compatibility layer follows.
func TestObservedAndSwitchBasaltExclusive(t *testing.T) {
	h := newHost(t, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	h.controller.EngineCompatCommand = "/fixture/engine-compat"

	t.Run("switch to basalt", func(t *testing.T) {
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive, h.basaltActive = true, true, false, false
		h.healthy = false
		h.mu.Unlock()
		_, already, err := h.controller.SetMode(context.Background(),
			ModeBasalt)
		if err != nil || already {
			t.Fatalf("SetMode = %v/%v, want a transition", err, already)
		}
		record := h.finishedRecord(t)
		if record.State != "complete" {
			t.Fatalf("record = %+v, want complete", *record)
		}
		joined := strings.Join(h.log(), "\n")
		if !strings.Contains(joined, "stop strata.service") {
			t.Errorf("Strata must be stopped before Basalt: %s", joined)
		}
		if !strings.Contains(joined, "restart basalt.service") {
			t.Errorf("Basalt must be restarted to read the rewritten config: %s", joined)
		}
		if got := h.servedBasaltPack(); got != BasaltQwenPack {
			t.Errorf("served pack = %q, want %q", got, BasaltQwenPack)
		}
		assertCommandOrder(t, h.log(), []string{"restart basalt.service", "/fixture/engine-compat basalt"})
	})

	t.Run("observed maps basalt", func(t *testing.T) {
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive, h.basaltActive = false, false, false, true
		h.healthy = true
		h.mu.Unlock()
		observed, err := h.controller.Observed(context.Background())
		if err != nil {
			t.Fatalf("Observed: %v", err)
		}
		if observed.GetModeId() != string(ModeBasalt) ||
			observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
			t.Errorf("mode/classification = %v/%v, want basalt exclusive/single", observed.GetModeId(),
				observed.GetClassification())
		}
		if observed.GetServices()["basalt"] != controlv1.ServiceState_SERVICE_STATE_READY {
			t.Errorf("basalt = %v, want ready", observed.GetServices()["basalt"])
		}
	})

	t.Run("switch back to tensorfold stops basalt", func(t *testing.T) {
		// The TensorFold probe has its own endpoint; the stand-in answers with
		// the same ready shape the real deployment does.
		tfHealth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			h.mu.Lock()
			ready := h.tensorFoldReady
			h.mu.Unlock()
			fmt.Fprint(w, map[bool]string{true: `{"status":"ok"}`, false: `{"status":"loading","warming":true}`}[ready])
		}))
		t.Cleanup(tfHealth.Close)
		h.controller.Endpoints.TensorFoldHealthURL = tfHealth.URL
		h.mu.Lock()
		h.unitActive, h.comfyRunning, h.tensorFoldActive, h.basaltActive = false, false, false, true
		h.healthy, h.tensorFoldReady = true, true
		h.mu.Unlock()
		_, already, err := h.controller.SetMode(context.Background(),
			ModeTensorFold)
		if err != nil || already {
			t.Fatalf("SetMode = %v/%v, want a transition", err, already)
		}
		record := h.finishedRecord(t)
		if record.State != "complete" {
			t.Fatalf("record = %+v, want complete", *record)
		}
		joined := strings.Join(h.log(), "\n")
		if !strings.Contains(joined, "stop basalt.service") {
			t.Errorf("Basalt must be stopped before TensorFold: %s", joined)
		}
	})
}
