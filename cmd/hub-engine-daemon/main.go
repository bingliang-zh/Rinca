// Command hub-engine-daemon is the single device agent: one binary, one unit,
// three modules.
//
//   - compat   :8192  data plane — hub inference and detection traffic,
//     translated per engine by internal/devicecompat; per-hub bearer tokens
//   - control  :8192  control plane — the Connect surface
//     /hub.hardware.control.v1.HardwareControlService; its own token
//   - monitor  :8192  read-only telemetry —
//     /hub.hardware.monitor.v1.HardwareMonitorService; its own token
//
// The route namespaces and token secrets keep the three surfaces apart even
// though they share one listener. The control module owns mode transitions and
// writes the compat module's active profile in process after every verified
// switch and at startup reconciliation; compat itself persists nothing.
package main

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	controlv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	controlv1connect "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1/controlv1connect"
	monitorv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1"
	monitorv1connect "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1/monitorv1connect"

	"github.com/bingliang-zh/Rinca/internal/devicecompat"
	"github.com/bingliang-zh/Rinca/internal/hardwaremonitor"
)

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func valueOr(value, fallback string) string {
	if strings.TrimSpace(value) != "" {
		return value
	}
	return fallback
}

// tokenFileReader reads the token per request so a rotated token applies
// without a restart.
func tokenFileReader(path string) (func() string, error) {
	if path == "" {
		return nil, fmt.Errorf("token file path is empty")
	}
	if _, err := os.Stat(path); err != nil {
		return nil, fmt.Errorf("token file %s is unavailable: %w", path, err)
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	seed := strings.TrimSpace(string(contents))
	return func() string {
		current, err := os.ReadFile(path)
		if err != nil {
			return seed
		}
		if rotated := strings.TrimSpace(string(current)); rotated != "" {
			return rotated
		}
		return seed
	}, nil
}

// multiTokenFileReader loads one token per line from each file; the compat
// data plane accepts any of them, one hub per line per file.
func multiTokenFileReader(paths ...string) func() []string {
	return func() []string {
		var out []string
		for _, path := range paths {
			if path == "" {
				continue
			}
			contents, err := os.ReadFile(path)
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(contents), "\n") {
				if token := strings.TrimSpace(line); token != "" {
					out = append(out, token)
				}
			}
		}
		return out
	}
}

func bearerToken(r *http.Request) string {
	const prefix = "Bearer "
	value := r.Header.Get("Authorization")
	if len(value) <= len(prefix) || value[:len(prefix)] != prefix {
		return ""
	}
	return value[len(prefix):]
}

func constantEquals(presented, expected string) bool {
	return subtle.ConstantTimeCompare([]byte(presented), []byte(expected)) == 1
}

func writeJSON(w http.ResponseWriter, status int, payload []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(payload)
}

func writeError(w http.ResponseWriter, status int, code string) {
	body, _ := json.Marshal(map[string]string{"error": code})
	writeJSON(w, status, body)
}

// ---- control plane service shell (from cmd/hardware-control-agent) --------

type controlService struct {
	manual    *serviceManager
	role      controlv1.ControllerRole
	validator protovalidate.Validator
}

func (a *controlService) GetStatus(_ context.Context, _ *connect.Request[controlv1.GetStatusRequest]) (*connect.Response[controlv1.GetStatusResponse], error) {
	panel := a.manual.panel()
	observed := &controlv1.ObservedState{Classification: controlv1.ModeClassification_MODE_CLASSIFICATION_UNKNOWN, Services: map[string]controlv1.ServiceState{}}
	for _, row := range panel.Rows {
		state := controlv1.ServiceState_SERVICE_STATE_UNSPECIFIED
		if row.State == "running" {
			state = controlv1.ServiceState_SERVICE_STATE_ACTIVE
		} else if row.State == "stopped" {
			state = controlv1.ServiceState_SERVICE_STATE_INACTIVE
		}
		observed.Services[row.Id] = state
	}
	status := &controlv1.GetStatusResponse{Role: a.role, Observed: observed, Panel: panel}
	if err := a.validator.Validate(status); err != nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("invalid_panel"))
	}
	return connect.NewResponse(status), nil
}

func (a *controlService) SetMode(_ context.Context, req *connect.Request[controlv1.SetModeRequest]) (*connect.Response[controlv1.SetModeResponse], error) {
	if req.Msg.Mode != 0 || req.Msg.ModeId != "" || req.Msg.Service == nil {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("invalid_action"))
	}
	op, reason := a.manual.apply(req.Msg.Service)
	if reason != "" {
		return nil, connect.NewError(connect.CodeAborted, errors.New(reason))
	}
	return connect.NewResponse(&controlv1.SetModeResponse{Operation: op}), nil
}

// ---- monitor service shell (from cmd/hardware-monitor-agent) ---------------

type monitorService struct {
	collector messageSource
	validator protovalidate.Validator
}

type messageSource interface {
	Message() *monitorv1.Snapshot
}

func (a *monitorService) GetSnapshot(ctx context.Context, req *connect.Request[monitorv1.GetSnapshotRequest]) (*connect.Response[monitorv1.GetSnapshotResponse], error) {
	message := a.collector.Message()
	if err := a.validator.Validate(message); err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("snapshot violates the contract: %w", err))
	}
	return connect.NewResponse(&monitorv1.GetSnapshotResponse{Snapshot: message}), nil
}

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "desktop-run", "desktop-stage", "desktop-enroll":
			desktopCommand(os.Args[1])
			if os.Args[1] != "desktop-run" {
				return
			}
		case "enroll":
			runEnrollCLI()
			return
		case "discover":
			runDiscoverCLI()
			return
		case "hub-link":
			runHubLinkCLI()
			return
		case "hub-ingress":
			runHubIngress()
			return
		case "managed-stage", "managed-enroll":
			runManagedInstallCLI(os.Args[1] == "managed-stage")
			return
		case "check-services":
			if len(os.Args) != 4 || (os.Args[3] != "host-only" && os.Args[3] != "unified") {
				log.Fatal("usage: hub-engine-daemon check-services /absolute/path.json host-only|unified")
			}
			if _, err := readServices(os.Args[2], os.Args[3] == "unified"); err != nil {
				log.Fatal(err)
			}
			fmt.Println("Service configuration is valid; no commands were run.")
			return
		}
	}
	host := devicecompat.HostID(env("HUB_ENGINE_HOST", "rebecca"))
	port := env("HUB_ENGINE_PORT", "8192")

	validator, err := protovalidate.New()
	if err != nil {
		log.Fatalf("contract validator unavailable: %v", err)
	}
	pairingsDir := os.Getenv("HUB_ENGINE_PAIRINGS_DIR")
	monitorOnly := os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1"
	surfaces, err := engineSurfaces(host, monitorOnly, validator)
	if err != nil {
		log.Fatal(err)
	}
	if pairingsDir != "" {
		// The shared runtime never binds a host TCP listener in managed mode.
		// Every pairing has its own authenticated userspace listener.
		log.Fatal(servePairingDirectory(context.Background(), pairingsDir, surfaces, validator))
	}

	dataTokens := multiTokenFileReader(os.Getenv("HUB_ENGINE_TOKEN_FILE"))
	// The listener is data-plane only: monitor and control tokens retired with
	// the inbound control surface (spec 63); those surfaces ride the dialer.
	mux := surfaces.bind(dataTokens, nil, nil)

	// The Hub-dialer (spec 63): monitor, control, and events ride the
	// device-initiated connection; the inbound listener stays data-plane only.
	// This branch is the plain (auth-off) runtime: a Hub that published a
	// tailnet dial address always pairs through HUB_ENGINE_PAIRINGS_DIR, whose
	// dialer routes through the pairing's own node. A plain-runtime state
	// that nonetheless carries a dial address reaches an address it cannot
	// route — timeouts and backoff, never a downgrade to the bootstrap URL.
	if hubURL := strings.TrimRight(os.Getenv("HUB_ENGINE_HUB_URL"), "/"); hubURL != "" {
		stateFile := enrollmentStatePath("hub-engine-daemon")
		dialSurfaces := hardwareSurfaces{monitor: surfaces.monitor, control: surfaces.control, engines: surfaces.engines}
		go func() {
			if err := dialHub(context.Background(), hubURL, stateFile, dialSurfaces, validator, nil); err != nil && !errors.Is(err, context.Canceled) {
				log.Printf("hub dial loop with %s stopped: %v", hubURL, err)
			}
		}()
	}

	// Enrollment state: the one-line `hub-engine-daemon enroll` subcommand writes
	// it; the service only verifies and reports, never auto-onboards.
	if hubURL := os.Getenv("HUB_ENGINE_HUB_URL"); hubURL != "" {
		go func() {
			target := enrollTarget{
				HubURL:    strings.TrimRight(hubURL, "/"),
				StateFile: enrollmentStatePath("hub-engine-daemon"),
			}
			// An authoritative 401 from the Hub retires the stored device token
			// locally (spec 63): the agent stops presenting it and waits for a
			// fresh enrollment instead of dialing forever with a dead secret.
			if enrolled, authoritative := verifyEnrollmentStatus(target); !enrolled && authoritative {
				if _, statErr := os.Stat(target.StateFile); statErr == nil {
					_ = os.Remove(target.StateFile)
					log.Printf("enrollment with %s was revoked at the Hub — run: hub-engine-daemon enroll", hubURL)
				}
				return
			}
			enrolled, err := VerifyEnrollment(target)
			if err != nil {
				log.Printf("enrollment check with %s failed: %v", hubURL, err)
			} else if !enrolled {
				log.Printf("not enrolled with %s — run: hub-engine-daemon enroll", hubURL)
			} else {
				log.Printf("enrollment with %s verified", hubURL)
			}
		}()
	}

	if monitorOnly {
		// LAN monitor-only workers dial out and do not bind a data-plane port.
		ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
		defer stop()
		signalDesktopReady()
		log.Printf("hub-engine-daemon host=%s running in monitor-only mode", host)
		<-ctx.Done()
		return
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(env("HUB_ENGINE_BIND", "127.0.0.1"), port))
	if err != nil {
		log.Fatalf("cannot listen on %s: %v", port, err)
	}
	signalDesktopReady()
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("hub-engine-daemon host=%s listening on :%s (control+monitor+data)", host, port)
	if err := server.Serve(listener); err != nil {
		log.Fatal(err)
	}
}

func engineSurfaces(host devicecompat.HostID, monitorOnly bool, validator protovalidate.Validator) (compatSurfaces, error) {
	monitorConfig, err := environmentConfig()
	if err != nil {
		return compatSurfaces{}, err
	}
	monitorService := &monitorService{collector: hardwaremonitor.NewCollector(monitorConfig), validator: validator}
	_, monitorHandler := monitorv1connect.NewHardwareMonitorServiceHandler(monitorService)
	surfaces := compatSurfaces{monitor: monitorHandler}
	if monitorOnly {
		// A worker must not load a controller, run its startup reconciliation,
		// or expose inference (even if controller variables are configured).
		return surfaces, nil
	}
	configPath, err := servicesConfigPath()
	if err != nil {
		return compatSurfaces{}, err
	}
	if configPath != "" {
		unified := monitorConfig.MemoryArchitecture == monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_UNIFIED
		cfg, err := readServices(configPath, unified)
		if err != nil {
			return compatSurfaces{}, err
		}
		manager := newServices(cfg, memoryReader(hardwaremonitor.NewCollector(monitorConfig), unified))
		surfaces.data = manager
		surfaces.engines = []engineAnnouncement{}
		for i, s := range cfg.Services {
			if s.IsLLM {
				surfaces.engines = append(surfaces.engines, engineAnnouncement{ID: s.ID, Name: s.Name})
			}
			go manager.watch(context.Background(), i)
		}
		role := controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA
		if host == devicecompat.HostSpark {
			role = controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD
		}
		_, surfaces.control = controlv1connect.NewHardwareControlServiceHandler(&controlService{manual: manager, role: role, validator: validator})
		return surfaces, nil
	}
	if host == "desktop" {
		surfaces.data, err = desktopEngine()
		return surfaces, err
	}
	compat, err := devicecompat.New(host, "127.0.0.1")
	if err != nil {
		return compatSurfaces{}, err
	}
	surfaces.data = compat.Handler()
	if fixed := os.Getenv("HUB_ENGINE_STATIC_PROFILE"); fixed != "" {
		return surfaces, compat.SetProfile(fixed)
	}
	// Keep inference reachable when one existing backend can be identified.
	// Never start, stop, or reconfigure a service in this read-only path.
	go func() {
		for compat.Profile() == nil {
			if matches, err := runningProfiles(host); err == nil && len(matches) == 1 {
				if compat.SetProfile(matches[0]) == nil {
					return
				}
			}
			time.Sleep(5 * time.Second)
		}
	}()
	return surfaces, nil
}

func environmentConfig() (hardwaremonitor.Config, error) {
	architecture := strings.ToLower(strings.TrimSpace(env("HARDWARE_MEMORY_ARCHITECTURE", "host-only")))
	switch architecture {
	case "host-only":
		return hardwaremonitor.Config{
			RootFS:             strings.TrimRight(strings.TrimSpace(os.Getenv("HARDWARE_AGENT_ROOTFS")), "/"),
			MemoryArchitecture: monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_HOST_ONLY,
		}, nil
	case "unified":
		return hardwaremonitor.Config{
			RootFS:             strings.TrimRight(strings.TrimSpace(os.Getenv("HARDWARE_AGENT_ROOTFS")), "/"),
			MemoryArchitecture: monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_UNIFIED,
		}, nil
	default:
		return hardwaremonitor.Config{}, fmt.Errorf("HARDWARE_MEMORY_ARCHITECTURE must be host-only or unified")
	}
}

// ---- auth ------------------------------------------------------------------

func bearerGuard(token func() string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if expected := token(); expected == "" || !constantEquals(bearerToken(r), expected) {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// dataPlaneGuard authorizes the compat data plane against the per-hub token
// set: one line per hub in HUB_ENGINE_TOKEN_FILE, any match serves.
func dataPlaneGuard(tokens func() []string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presented := bearerToken(r)
		allowed := false
		for _, expected := range tokens() {
			if expected != "" && constantEquals(presented, expected) {
				allowed = true
				break
			}
		}
		if !allowed {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"unauthorized","type":"upstream_error"}}`))
			return
		}
		next.ServeHTTP(w, r)
	})
}
