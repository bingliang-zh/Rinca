package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/bingliang-zh/Rinca/internal/devicecompat"
	"github.com/bingliang-zh/Rinca/internal/hardwaremonitor"
	pb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	"google.golang.org/protobuf/proto"
)

var (
	startTimeout    = 15 * time.Minute
	stopTimeout     = 2 * time.Minute
	rollbackTimeout = 30 * time.Second
)

type serviceManager struct {
	media          []mediaAnnouncement
	gateways       map[string]http.Handler
	ops            map[string]http.Handler
	cfg            servicesConfig
	engines        map[string]*devicecompat.Engine
	measure        func() []*pb.MemoryPool
	mu             sync.Mutex
	rows           []*pb.ManualService
	generation     []uint64
	busy           []bool
	cancel         []context.CancelFunc
	ready          []bool
	catalogChanged chan<- struct{}
}

func newServices(cfg servicesConfig, measure func() []*pb.MemoryPool) *serviceManager {
	m := &serviceManager{gateways: map[string]http.Handler{}, ops: map[string]http.Handler{}, cfg: cfg, measure: measure, engines: map[string]*devicecompat.Engine{}, generation: make([]uint64, len(cfg.Services)), busy: make([]bool, len(cfg.Services)), cancel: make([]context.CancelFunc, len(cfg.Services))}
	m.ready = make([]bool, len(cfg.Services))
	for _, s := range cfg.Services {
		m.rows = append(m.rows, &pb.ManualService{Id: s.ID, Name: s.Name, State: "unknown", IsLlm: s.IsLLM, MemoryBudget: s.MemoryBudget.message()})
		if s.IsLLM {
			m.engines[s.ID] = devicecompat.NewEngine(s.port)
		} else if s.Kind != "" {
			m.addMedia(s)
		}
	}
	return m
}

// This is always behind the per-pairing data-plane guard. No local URL,
// command or arbitrary path is supplied over the control connection.
func (m *serviceManager) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	path, scoped := strings.CutPrefix(r.URL.Path, "/services/")
	id, rest, hasPath := strings.Cut(path, "/")
	var handler http.Handler
	if scoped {
		if e := m.engines[id]; e != nil {
			handler = e
		} else {
			handler = m.gateways[id]
		}
	} else if path, ok := strings.CutPrefix(r.URL.Path, "/ops/"); ok {
		id, rest, hasPath = strings.Cut(path, "/")
		handler = m.ops[id]
	}
	if !hasPath || handler == nil {
		http.NotFound(w, r)
		return
	}
	r = r.Clone(r.Context())
	r.URL.Path = "/" + rest
	r.URL.RawPath = ""
	handler.ServeHTTP(w, r)
}

func memoryReader(c *hardwaremonitor.Collector, unified bool) func() []*pb.MemoryPool {
	read := func(kind string, total, used *float64) *pb.MemoryPool {
		p := &pb.MemoryPool{Kind: kind}
		if total != nil && used != nil && *total > 0 && *used >= 0 && *used <= *total {
			p.Total = proto.Uint32(uint32(*total / (1 << 20)))
			p.Free = proto.Uint32(uint32((*total - *used) / (1 << 20)))
		}
		return p
	}
	return func() []*pb.MemoryPool {
		ram, _ := c.MemoryMetrics()
		if unified {
			return []*pb.MemoryPool{read("unifiedMiB", ram.TotalBytes, ram.UsedBytes)}
		}
		pools := []*pb.MemoryPool{read("ramMiB", ram.TotalBytes, ram.UsedBytes)}
		ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		defer cancel()
		devices, _ := c.AcceleratorsContext(ctx)
		if len(devices) == 1 {
			gpu := devices[0]
			pools = append(pools, read("vramMiB", gpu.MemoryTotalBytes, gpu.MemoryUsedBytes))
		}
		return pools
	}
}

// Must hold mu. Physical free memory already includes running workloads.
func (m *serviceManager) pools() []*pb.MemoryPool {
	pools := m.measure()
	for _, p := range pools {
		p.Headroom = m.cfg.Headroom[p.Kind]
		for i, row := range m.rows {
			if row.State == "starting" {
				p.Pending += m.cfg.Services[i].MemoryBudget[p.Kind]
			}
		}
	}
	return pools
}
func (m *serviceManager) panel() *pb.ServicePanel {
	m.mu.Lock()
	defer m.mu.Unlock()
	panel := proto.CloneOf(&pb.ServicePanel{Rows: m.rows, Pools: m.pools()})
	// A running process can be stopped even when its model is not serving.
	for _, row := range panel.Rows {
		if row.Backend == "not_ready" {
			row.Backend = ""
			if row.Error == "" {
				row.Error = "model_not_ready"
			}
		}
	}
	return panel
}
func fits(pools []*pb.MemoryPool, need budget) bool {
	for k, v := range need {
		if v == 0 {
			continue
		}
		ok := false
		for _, p := range pools {
			if p.Kind == k && p.Free != nil && *p.Free >= v+p.Headroom+p.Pending {
				ok = true
			}
		}
		if !ok {
			return false
		}
	}
	return true
}

// The only shell strings executed are operator-authored config values. Never
// interpolate a Hub parameter or send process output back to a paired Hub.
func localCommand(ctx context.Context, command string) *exec.Cmd {
	cmd := serviceCommand(ctx, command)
	cmd.WaitDelay = 200 * time.Millisecond
	return cmd
}

type statusText []byte

func (s *statusText) Write(p []byte) (int, error) {
	if len(*s) < 256 {
		*s = append(*s, p[:min(256-len(*s), len(p))]...)
	}
	return len(p), nil
}
func observeService(ctx context.Context, command string) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	cmd := localCommand(ctx, command)
	var output statusText
	cmd.Stdout = &output
	err := cmd.Run()
	if ctx.Err() != nil {
		return "unknown"
	}
	switch strings.TrimSpace(string(output)) {
	case "activating":
		return "starting"
	case "deactivating":
		return "stopping"
	case "failed":
		return "unknown"
	}
	if err == nil {
		return "running"
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 3 {
		return "stopped"
	}
	return "unknown"
}
func (m *serviceManager) probe(ctx context.Context, i int) (string, string) {
	s := m.cfg.Services[i]
	state := observeService(ctx, s.Commands["status"])
	engine := m.engines[s.ID]
	if engine == nil {
		return state, ""
	}
	if state != "running" {
		engine.Reset()
		return state, ""
	}
	if !engine.Discover(ctx) {
		return "running", "not_ready"
	}
	return state, engine.Label()
}

// Called under mu for both passive observations and completed commands. The
// transient starting/stopping row is not proof that a model can serve traffic.
func (m *serviceManager) observed(i int, state, label string) {
	row := m.rows[i]
	row.State, row.Backend = state, label
	ready := state == "running" && label != "not_ready"
	if ready {
		row.Error = ""
	}
	if row.IsLlm && m.ready[i] != ready {
		m.ready[i] = ready
		select {
		case m.catalogChanged <- struct{}{}:
		default: // One outstanding refresh covers all routes of this device.
		}
	}
}

func (m *serviceManager) watch(ctx context.Context, i int) {
	for ctx.Err() == nil {
		m.mu.Lock()
		generation, busy := m.generation[i], m.busy[i]
		m.mu.Unlock()
		if !busy {
			state, label := m.probe(ctx, i)
			m.mu.Lock()
			if m.generation[i] == generation {
				m.observed(i, state, label)
			}
			m.mu.Unlock()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(3 * time.Second):
		}
	}
}

func (m *serviceManager) hasPending() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, busy := range m.busy {
		if busy {
			return true
		}
	}
	return false
}

func (m *serviceManager) apply(a *pb.ServiceAction) (*pb.Operation, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if a == nil || a.Action != "start" && a.Action != "stop" {
		return nil, "invalid_action"
	}
	for i, row := range m.rows {
		if row.Id != a.Id {
			continue
		}
		s := m.cfg.Services[i]
		cancellingStart := a.Action == "stop" && row.State == "starting"
		if !cancellingStart && (m.busy[i] || row.State == "starting" || row.State == "stopping") {
			return nil, "operation_pending"
		}
		if row.State == "unknown" {
			return nil, "status_unavailable"
		}
		op := &pb.Operation{Id: fmt.Sprintf("%x", time.Now().UnixNano()), Phase: a.Action, State: pb.OperationState_OPERATION_STATE_COMPLETE}
		if !cancellingStart && (row.State == "running") == (a.Action == "start") {
			return op, ""
		}
		if a.Action == "start" && len(s.MemoryBudget) > 0 && !fits(m.pools(), s.MemoryBudget) {
			return nil, "insufficient_memory"
		}
		if m.cancel[i] != nil {
			m.cancel[i]()
			m.cancel[i] = nil
		}
		m.busy[i] = true
		m.generation[i]++
		gen := m.generation[i]
		row.Error = ""
		row.State = "starting"
		if a.Action == "stop" {
			row.State = "stopping"
		}
		timeout := startTimeout
		if a.Action == "stop" {
			timeout = stopTimeout
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		m.cancel[i] = cancel
		op.State = pb.OperationState_OPERATION_STATE_PENDING
		go m.run(ctx, cancel, i, a.Action, gen)
		return op, ""
	}
	return nil, "unknown_service"
}
func (m *serviceManager) run(ctx context.Context, cancel context.CancelFunc, i int, action string, gen uint64) {
	defer cancel()
	failed := ""
	if localCommand(ctx, m.cfg.Services[i].Commands[action]).Run() != nil {
		failed = "command_failed"
	}
	state, label := "unknown", ""
	for ctx.Err() == nil {
		state, label = m.probe(ctx, i)
		started := action == "start" && state == "running" && label != "not_ready"
		stopped := action == "stop" && state == "stopped"
		if failed != "" || started || stopped {
			break
		}
		select {
		case <-ctx.Done():
		case <-time.After(time.Second):
		}
	}
	if ctx.Err() != nil && failed == "" {
		failed = "operation_timeout"
	}
	m.mu.Lock()
	superseded := m.generation[i] != gen
	m.mu.Unlock()
	if superseded {
		return
	}
	// Roll back a failed or timed-out start so a crash-looping unit (e.g.
	// systemd activating/auto-restart) does not pin the UI in "starting" and
	// hold its pending memory budget indefinitely.
	if action == "start" && failed != "" {
		if stopCmd := m.cfg.Services[i].Commands["stop"]; stopCmd != "" {
			rbCtx, rbCancel := context.WithTimeout(context.Background(), rollbackTimeout)
			_ = localCommand(rbCtx, stopCmd).Run()
			for rbCtx.Err() == nil {
				state, label = m.probe(rbCtx, i)
				if state == "stopped" {
					break
				}
				select {
				case <-rbCtx.Done():
				case <-time.After(250 * time.Millisecond):
				}
			}
			rbCancel()
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.generation[i] != gen {
		return
	}
	m.observed(i, state, label)
	m.rows[i].Error = failed
	m.busy[i] = false
	m.cancel[i] = nil
}
