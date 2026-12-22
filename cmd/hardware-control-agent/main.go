// Command hardware-control-agent switches one host between fixed GPU workload
// profiles for the Hub.
//
// The single encoding is the Connect surface
// /hub.hardware.control.v1.HardwareControlService, where generated types plus
// Protovalidate rules are the contract.
//
// The agent controls only its configured profile set. It never accepts an
// arbitrary command, unit name, or path.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
	"github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1/controlv1connect"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/hardwarecontrol"
)

// controller is the role the HTTP layer needs. Keeping it an interface lets
// tests inject a contract violation without a host to control.
type controller interface {
	Observed(ctx context.Context) (*controlv1.ObservedState, error)
	SetMode(ctx context.Context, mode hardwarecontrol.Mode) (*hardwarecontrol.Operation, bool, error)
	LoadOperation() *hardwarecontrol.Operation
}

type agent struct {
	controller controller
	role       controlv1.ControllerRole
	validator  protovalidate.Validator
	token      func() string
}

// statusMessage assembles the contract status and checks it before it leaves the
// process, so a controller regression fails here instead of arriving at the Hub
// as an unexplained error. Both encodings answer from this one message.
func (a *agent) statusMessage(ctx context.Context) (*controlv1.GetStatusResponse, *hardwarecontrol.Operation, error) {
	observed, err := a.controller.Observed(ctx)
	if err != nil {
		return nil, nil, err
	}
	record := a.controller.LoadOperation()
	response := &controlv1.GetStatusResponse{Role: a.role, Observed: observed}
	if cataloger, ok := a.controller.(interface {
		ModeCatalog() []*controlv1.ModeCatalogEntry
	}); ok {
		response.Modes = cataloger.ModeCatalog()
	}
	if record != nil {
		response.Operation = record.Message()
	}
	if err := a.validator.Validate(response); err != nil {
		return nil, nil, connect.NewError(connect.CodeInternal, fmt.Errorf("status violates the contract: %w", err))
	}
	return response, record, nil
}

// GetStatus implements the contract service.
func (a *agent) GetStatus(ctx context.Context, _ *connect.Request[controlv1.GetStatusRequest]) (*connect.Response[controlv1.GetStatusResponse], error) {
	status, _, err := a.statusMessage(ctx)
	if err != nil && connect.CodeOf(err) == connect.CodeInternal {
		return nil, err
	}
	if err != nil {
		return nil, connect.NewError(connect.CodeUnavailable, err)
	}
	return connect.NewResponse(status), nil
}

// SetMode implements the contract service.
func (a *agent) SetMode(ctx context.Context, req *connect.Request[controlv1.SetModeRequest]) (*connect.Response[controlv1.SetModeResponse], error) {
	mode := hardwarecontrol.RequestedMode(req.Msg)
	record, alreadyActive, err := a.controller.SetMode(ctx, mode)
	if err != nil {
		switch hardwarecontrol.CodeOf(err) {
		case hardwarecontrol.CodeOperationPending:
			return nil, connect.NewError(connect.CodeAborted, err)
		case hardwarecontrol.CodeModeInvalid:
			return nil, connect.NewError(connect.CodeInvalidArgument, err)
		default:
			return nil, connect.NewError(connect.CodeUnavailable, err)
		}
	}
	message := record.Message()
	if alreadyActive {
		message = &controlv1.Operation{
			Mode:   hardwarecontrol.LegacyMode(mode),
			ModeId: string(mode),
			State:  controlv1.OperationState_OPERATION_STATE_COMPLETE,
			Phase:  "already-active",
		}
	}
	if err := a.validator.Validate(&controlv1.SetModeResponse{Operation: message}); err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("operation violates the contract: %w", err))
	}
	return connect.NewResponse(&controlv1.SetModeResponse{Operation: message}), nil
}

// tokenReader reads the token per request so a rotated token applies without a
// restart.
func tokenReader() (func() string, error) {
	path := strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_TOKEN_FILE"))
	contents, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("hardware control agent token file is unavailable: %w", err)
	}
	return func() string { return strings.TrimSpace(string(contents)) }, nil
}

func (a *agent) authorized(r *http.Request) bool {
	expected := a.token()
	if expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+expected)) == 1
}

func writeJSON(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func writeError(w http.ResponseWriter, status int, code string) {
	body, _ := json.Marshal(map[string]string{"error": code})
	writeJSON(w, status, body)
}

// guard adds token authentication, which belongs to the agent rather than to one
// route.
func (a *agent) guard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *agent) routes() http.Handler {
	mux := http.NewServeMux()
	_, handler := controlv1connect.NewHardwareControlServiceHandler(a)
	mux.Handle(controlv1connect.HardwareControlServiceGetStatusProcedure, a.guard(handler))
	mux.Handle(controlv1connect.HardwareControlServiceSetModeProcedure, a.guard(handler))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { writeError(w, http.StatusNotFound, "not_found") })
	return mux
}

func commandRunner(ctx context.Context, timeout time.Duration, argv ...string) (string, error) {
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	output, err := exec.CommandContext(ctx, argv[0], argv[1:]...).Output()
	return strings.TrimSpace(string(output)), err
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func valueOr(value, fallback string) string {
	if strings.TrimSpace(value) != "" {
		return value
	}
	return fallback
}

func configure() (*hardwarecontrol.Controller, error) {
	role := strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_ROLE"))
	stateFile := strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_STATE_FILE"))
	tokenFile := strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_TOKEN_FILE"))
	// The variable keeps its deployed name; the prefix avoids a collision with
	// variables the Hub process itself exports.
	strataConfig := valueOr(firstNonEmpty(
		os.Getenv("HARDWARE_CONTROL_STRATA_CONFIG"), os.Getenv("STRATA_CONFIG_FILE")),
		"/home/bl/Services/strata-nvfp4-20261027/strata-nvfp4-coexist.json")

	readyTimeout := 900
	if raw := strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_READY_TIMEOUT_SECONDS")); raw != "" {
		parsed, err := strconv.Atoi(raw)
		if err != nil || parsed < 1 {
			return nil, fmt.Errorf("hardware control readiness timeout must be a positive number of seconds")
		}
		readyTimeout = parsed
	}
	hardwarecontrol.StrataReadyTimeout = time.Duration(readyTimeout) * time.Second

	basaltConfig := valueOr(os.Getenv("HARDWARE_CONTROL_BASALT_CONFIG"), hardwarecontrol.BasaltConfigPath)
	// Modes-file steps rewrite the deployed config through BASALT_CONFIG so a
	// test host can point the catalog at a stand-in file.
	os.Setenv("BASALT_CONFIG", basaltConfig)
	controller := &hardwarecontrol.Controller{
		StrataConfig:             strataConfig,
		StateFile:                stateFile,
		ComfyContainer:           "comfyui",
		StrataUnit:               "strata.service",
		TensorFoldUnit:           valueOr(os.Getenv("HARDWARE_CONTROL_TENSORFOLD_UNIT"), hardwarecontrol.TensorFoldUnit),
		BasaltConfig:             basaltConfig,
		ModesFile:                valueOr(os.Getenv("HARDWARE_CONTROL_MODES_FILE"), hardwarecontrol.DefaultModesFile),
		TensorFoldPrepareCommand: strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_TENSORFOLD_PREPARE_COMMAND")),
		EngineCompatCommand:      strings.TrimSpace(os.Getenv("HARDWARE_CONTROL_ENGINE_COMPAT_COMMAND")),
		Run:                      commandRunner,
		Endpoints: hardwarecontrol.Endpoints{
			Systemctl:           valueOr(os.Getenv("HARDWARE_CONTROL_SYSTEMCTL"), hardwarecontrol.DefaultEndpoints.Systemctl),
			Docker:              valueOr(os.Getenv("HARDWARE_CONTROL_DOCKER"), hardwarecontrol.DefaultEndpoints.Docker),
			HealthURL:           valueOr(os.Getenv("HARDWARE_CONTROL_HEALTH_URL"), hardwarecontrol.DefaultEndpoints.HealthURL),
			TensorFoldHealthURL: valueOr(os.Getenv("HARDWARE_CONTROL_TENSORFOLD_HEALTH_URL"), hardwarecontrol.DefaultEndpoints.TensorFoldHealthURL),
		},
	}
	switch role {
	case "rebecca":
		controller.Role = controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA
		controller.ManageBreezeTTS = os.Getenv("HARDWARE_CONTROL_MANAGE_BREEZE_TTS") == "1"
	case "spark-head":
		controller.Role = controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD
	default:
		return nil, fmt.Errorf("hardware control agent configuration is incomplete")
	}
	if tokenFile == "" || stateFile == "" {
		return nil, fmt.Errorf("hardware control agent configuration is incomplete")
	}
	if info, err := os.Stat(tokenFile); err != nil || info.IsDir() {
		return nil, fmt.Errorf("hardware control agent token file is unavailable")
	}
	if controller.Role == controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA {
		if info, err := os.Stat(strataConfig); err != nil || info.IsDir() {
			return nil, fmt.Errorf("Strata configuration is unavailable")
		}
	}
	if controller.Role == controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD {
		if _, err := exec.LookPath("sudo"); err != nil {
			return nil, fmt.Errorf("Spark control requires sudo")
		}
	}
	return controller, nil
}

func main() {
	controller, err := configure()
	if err != nil {
		log.Fatal(err)
	}
	validator, err := protovalidate.New()
	if err != nil {
		log.Fatalf("contract validator unavailable: %v", err)
	}
	// A record still pending means the previous process died mid-switch.
	controller.Recover()

	token, err := tokenReader()
	if err != nil {
		log.Fatal(err)
	}
	instance := &agent{controller: controller, role: controller.Role, validator: validator, token: token}
	address := net.JoinHostPort(
		valueOr(os.Getenv("HARDWARE_CONTROL_BIND"), "127.0.0.1"),
		valueOr(os.Getenv("HARDWARE_CONTROL_PORT"), "8192"),
	)
	listener, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatalf("cannot listen on %s: %v", address, err)
	}
	server := &http.Server{Handler: instance.routes(), ReadHeaderTimeout: 5 * time.Second}
	log.Printf("hardware-control-agent listening on %s role=%s", listener.Addr(), os.Getenv("HARDWARE_CONTROL_ROLE"))
	go controller.ReconcileBreezeOnStartup(context.Background())
	if err := server.Serve(listener); err != nil {
		log.Fatal(err)
	}
}
