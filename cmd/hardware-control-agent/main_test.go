package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"buf.build/go/protovalidate"
	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/hardwarecontrol"
)

// stub is the host the HTTP layer believes it controls.
type stub struct {
	observed *controlv1.ObservedState
	record   *hardwarecontrol.Operation
	err      error
	setErr   error
	accepted hardwarecontrol.Mode
}

func (s *stub) Observed(context.Context) (*controlv1.ObservedState, error) {
	return s.observed, s.err
}

func (s *stub) LoadOperation() *hardwarecontrol.Operation { return s.record }

func (s *stub) SetMode(_ context.Context, mode hardwarecontrol.Mode) (*hardwarecontrol.Operation, bool, error) {
	s.accepted = mode
	if mode == "" {
		return nil, false, hardwarecontrol.Error{Code: hardwarecontrol.CodeModeInvalid}
	}
	if s.setErr != nil {
		return nil, false, s.setErr
	}
	if string(mode) == s.observed.GetModeId() {
		return &hardwarecontrol.Operation{Mode: string(mode), State: "complete",
			Phase: "already-active", StartedAt: 7}, true, nil
	}
	return &hardwarecontrol.Operation{ID: "op-1", Mode: string(mode), State: "pending",
		Phase: "queued", StartedAt: 7}, false, nil
}

// newTestAgent wires the HTTP layer around a stub host, as the command does on a
// real host.
func newTestAgent(t *testing.T, host controller, role controlv1.ControllerRole) *agent {
	t.Helper()
	validator, err := protovalidate.New()
	if err != nil {
		t.Fatalf("protovalidate: %v", err)
	}
	return &agent{controller: host, role: role, validator: validator,
		token: func() string { return "token-value" }}
}

func coexistHost() *stub {
	reserve := uint32(hardwarecontrol.StrataExclusiveReserveMiB)
	return &stub{observed: &controlv1.ObservedState{
		Mode:           controlv1.HardwareMode_HARDWARE_MODE_UNSPECIFIED,
		ModeId:         string(hardwarecontrol.ModeBasaltComfyUI),
		Classification: controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE,
		Ready:          true, ReserveMib: &reserve,
		Services: map[string]controlv1.ServiceState{"basalt": controlv1.ServiceState_SERVICE_STATE_READY},
	}}
}

// do sends one request through the agent's routes.
func (a *agent) do(method, path, body string, authorized bool) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	if authorized {
		request.Header.Set("Authorization", "Bearer token-value")
	}
	if body != "" {
		request.Header.Set("Content-Type", "application/json")
	}
	recorder := httptest.NewRecorder()
	a.routes().ServeHTTP(recorder, request)
	return recorder
}

// The connect surface must describe the host with contract spellings the Hub
// decodes through the generated types.
func TestConnectServesStatus(t *testing.T) {
	instance := newTestAgent(t, coexistHost(), controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	recorder := instance.do(http.MethodPost,
		"/hub.hardware.control.v1.HardwareControlService/GetStatus", "{}", true)
	if recorder.Code != http.StatusOK {
		t.Fatalf("connect status = %d body %s", recorder.Code, recorder.Body)
	}
	var envelope struct {
		Observed struct {
			ModeId         string  `json:"modeId"`
			ReserveMib     float64 `json:"reserveMib"`
			Classification string  `json:"classification"`
		} `json:"observed"`
		Role string `json:"role"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatal(err)
	}
	if envelope.Role != "CONTROLLER_ROLE_REBECCA" ||
		envelope.Observed.ModeId != string(hardwarecontrol.ModeBasaltComfyUI) ||
		envelope.Observed.Classification != "MODE_CLASSIFICATION_SINGLE_PROFILE" ||
		envelope.Observed.ReserveMib != float64(hardwarecontrol.StrataExclusiveReserveMiB) {
		t.Errorf("connect status = %s", recorder.Body)
	}
}

// A busy host must answer 409 with the code the Hub surfaces, an unusable
// profile 400, and an already-active profile a normal 200 response.
func TestSetModeConnectResponses(t *testing.T) {
	cases := []struct {
		name     string
		body     string
		before   func(*stub)
		wantCode int
		wantBody string
	}{
		{"accepted", `{"mode":"HARDWARE_MODE_STRATA_EXCLUSIVE"}`, nil, http.StatusOK, `"OPERATION_STATE_PENDING"`},
		{"already active", `{"modeId":"basalt-comfyui"}`, nil, http.StatusOK, `"already-active"`},
		{"conflicting dual fields", `{"mode":"HARDWARE_MODE_STRATA_EXCLUSIVE","modeId":"basalt-comfyui"}`, nil, http.StatusBadRequest, `invalid_argument`},
		{"unknown profile", `{"mode":"strata-turbo"}`, nil, http.StatusBadRequest, "invalid_argument"},
		{"unspecified mode", `{}`, nil, http.StatusBadRequest, "mode_invalid"},
		{"a switch is running", `{"mode":"HARDWARE_MODE_STRATA_EXCLUSIVE"}`,
			func(s *stub) { s.setErr = hardwarecontrol.Error{Code: hardwarecontrol.CodeOperationPending} },
			http.StatusConflict, "operation_pending"},
		{"host unreadable", `{"mode":"HARDWARE_MODE_STRATA_EXCLUSIVE"}`,
			func(s *stub) { s.setErr = hardwarecontrol.Error{Code: hardwarecontrol.CodeDockerMissing} },
			http.StatusServiceUnavailable, "docker_unavailable"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			host := coexistHost()
			if testCase.before != nil {
				testCase.before(host)
			}
			instance := newTestAgent(t, host, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
			recorder := instance.do(http.MethodPost,
				"/hub.hardware.control.v1.HardwareControlService/SetMode", testCase.body, true)
			if recorder.Code != testCase.wantCode {
				t.Errorf("status = %d body %s, want %d", recorder.Code, recorder.Body, testCase.wantCode)
			}
			if !strings.Contains(recorder.Body.String(), testCase.wantBody) {
				t.Errorf("body = %s, want it to contain %s", recorder.Body, testCase.wantBody)
			}
		})
	}
}

func TestRoutesRequireTheTokenAndKnownMethods(t *testing.T) {
	instance := newTestAgent(t, coexistHost(), controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	path := "/hub.hardware.control.v1.HardwareControlService/GetStatus"
	if code := instance.do(http.MethodPost, path, "{}", false).Code; code != http.StatusUnauthorized {
		t.Errorf("%s without a token = %d, want 401", path, code)
	}
	if code := instance.do(http.MethodGet, path, "", true).Code; code != http.StatusMethodNotAllowed {
		t.Errorf("GET on the connect path = %d, want 405", code)
	}
	if code := instance.do(http.MethodGet, "/nope", "", true).Code; code != http.StatusNotFound {
		t.Errorf("unknown route = %d, want 404", code)
	}
}

// An unreadable host and a broken contract are different failures: the first
// stays a 503 with its code, the second fails closed instead of serving bytes
// the Hub would reject with an opaque error.
func TestStatusFailuresAreDistinguished(t *testing.T) {
	host := coexistHost()
	host.err = hardwarecontrol.Error{Code: hardwarecontrol.CodeConfigMissing}
	instance := newTestAgent(t, host, controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	recorder := instance.do(http.MethodPost,
		"/hub.hardware.control.v1.HardwareControlService/GetStatus", "{}", true)
	if recorder.Code != http.StatusServiceUnavailable ||
		!strings.Contains(recorder.Body.String(), hardwarecontrol.CodeConfigMissing) {
		t.Errorf("unreadable host = %d %s", recorder.Code, recorder.Body)
	}

	broken := newTestAgent(t, &stub{observed: &controlv1.ObservedState{}},
		controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA)
	recorder = broken.do(http.MethodPost,
		"/hub.hardware.control.v1.HardwareControlService/GetStatus", "{}", true)
	if recorder.Code != http.StatusInternalServerError ||
		!strings.Contains(recorder.Body.String(), "contract") {
		t.Errorf("contract violation = %d %s, want it to name the contract",
			recorder.Code, recorder.Body)
	}
}
