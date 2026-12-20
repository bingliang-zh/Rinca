// Command hardware-monitor-agent serves one read-only hardware telemetry
// snapshot route for the Hub.
//
// The single encoding is the Connect RPC surface
// POST /hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot, where the
// generated types plus Protovalidate rules are the contract.
//
// The agent inspects no processes or containers and exposes no mutation, shell,
// or arbitrary-file API.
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
	"strings"
	"time"

	"buf.build/go/protovalidate"
	"connectrpc.com/connect"
	monitorv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1"
	"github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1/monitorv1connect"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/hardwaremonitor"
)

// messageSource is the collector role the agent needs: produce one contract
// message. Keeping it an interface lets tests inject a contract violation.
type messageSource interface {
	Message() *monitorv1.Snapshot
}

type agent struct {
	collector messageSource
	validator protovalidate.Validator
	token     func() string
}

// GetSnapshot implements the contract service. Output is validated against the
// contract before it leaves the process, so a collector regression fails here
// rather than as an unexplained Hub error.
func (a *agent) GetSnapshot(ctx context.Context, req *connect.Request[monitorv1.GetSnapshotRequest]) (*connect.Response[monitorv1.GetSnapshotResponse], error) {
	message := a.collector.Message()
	if err := a.validator.Validate(message); err != nil {
		return nil, connect.NewError(connect.CodeInternal, fmt.Errorf("snapshot violates the contract: %w", err))
	}
	return connect.NewResponse(&monitorv1.GetSnapshotResponse{Snapshot: message}), nil
}

func (a *agent) authorized(r *http.Request) bool {
	expected := strings.TrimSpace(a.token())
	supplied := r.Header.Get("Authorization")
	if expected == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(supplied), []byte("Bearer "+expected)) == 1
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

func (a *agent) routes() http.Handler {
	mux := http.NewServeMux()
	path, handler := monitorv1connect.NewHardwareMonitorServiceHandler(a)
	mux.Handle(path, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !a.authorized(r) {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		handler.ServeHTTP(w, r)
	}))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { writeError(w, http.StatusNotFound, "not_found") })
	return logging(mux)
}

// logging keeps request logs bounded and never includes headers or query data.
func logging(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(recorder, r)
		log.Printf("%s %s %d %s", r.RemoteAddr, r.URL.Path, recorder.status, time.Since(start).Round(time.Millisecond))
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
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

func env(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

func tokenReader() (func() string, error) {
	inline := strings.TrimSpace(os.Getenv("HARDWARE_AGENT_TOKEN"))
	if inline != "" {
		return func() string { return inline }, nil
	}
	path := env("HARDWARE_AGENT_TOKEN_FILE", "/etc/ai-proxy-hub/hardware-monitor-agent.token")
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("hardware monitor agent token is not configured: %w", err)
	}
	token := strings.TrimSpace(string(data))
	if token == "" {
		return nil, fmt.Errorf("hardware monitor agent token is not configured")
	}
	// The token file is read per request so a rotated token applies without a
	// restart, matching the previous agent.
	return func() string {
		current, err := os.ReadFile(path)
		if err != nil {
			return token
		}
		if rotated := strings.TrimSpace(string(current)); rotated != "" {
			return rotated
		}
		return token
	}, nil
}

func main() {
	cfg, err := environmentConfig()
	if err != nil {
		log.Fatal(err)
	}
	token, err := tokenReader()
	if err != nil {
		log.Fatal(err)
	}
	validator, err := protovalidate.New()
	if err != nil {
		log.Fatalf("contract validator unavailable: %v", err)
	}
	agent := &agent{collector: hardwaremonitor.NewCollector(cfg), validator: validator, token: token}

	address := net.JoinHostPort(env("HARDWARE_AGENT_BIND", "127.0.0.1"), env("HARDWARE_AGENT_PORT", "8191"))
	listener, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatalf("cannot listen on %s: %v", address, err)
	}
	server := &http.Server{Handler: agent.routes(), ReadHeaderTimeout: 5 * time.Second}
	hostname, _ := os.Hostname()
	// The resolved address is logged so a test can bind port 0 and still reach
	// the agent.
	log.Printf("hardware-monitor-agent listening on %s host=%s", listener.Addr(), hostname)
	if err := server.Serve(listener); err != nil {
		log.Fatal(err)
	}
}
