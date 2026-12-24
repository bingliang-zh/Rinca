package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"reflect"
	"sync"
	"time"

	"buf.build/go/protovalidate"
	pb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	"github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1/controlv1connect"
)

// One runtime is shared by the LAN listener and all managed pairings. A
// generation is replaced as a unit: routes, control handler and announcements.
type serviceRuntime struct {
	path      string
	unified   bool
	measure   func() []*pb.MemoryPool
	fallback  http.Handler
	role      pb.ControllerRole
	validator protovalidate.Validator

	mu             sync.RWMutex
	deviceName     string
	manager        *serviceManager
	control        http.Handler
	engines        []engineAnnouncement
	changed        chan struct{}
	catalogChanged chan struct{}
	stopProbes     context.CancelFunc
	// Only reload (the single filesystem polling loop) writes this.
	invalid bool
}

func newServiceRuntime(path string, unified bool, measure func() []*pb.MemoryPool, fallback http.Handler, role pb.ControllerRole, validator protovalidate.Validator) *serviceRuntime {
	return &serviceRuntime{path: path, unified: unified, measure: measure, fallback: fallback, role: role, validator: validator, changed: make(chan struct{}), catalogChanged: make(chan struct{}, 1)}
}

func (s *serviceRuntime) reload(ctx context.Context) {
	cfg, err := readServices(s.path, s.unified)
	present := err == nil
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		if !s.invalid {
			log.Print("engine service config rejected; keeping the previous configuration")
		}
		s.invalid = true
		return
	}
	s.invalid = false

	s.mu.Lock()
	defer s.mu.Unlock()
	name := ""
	if present && cfg.DeviceName != nil {
		name = *cfg.DeviceName
	}
	cfg.DeviceName = nil // Renaming never restarts service probes.
	if name != s.deviceName {
		s.deviceName = name
		s.notifyLocked()
	}
	configured := present && len(cfg.Services) > 0
	if s.manager == nil && !configured || s.manager != nil && configured && reflect.DeepEqual(s.manager.cfg, cfg) {
		return
	}
	// ServeControl holds a read lock through admission. Once we have the
	// write lock no command can be admitted to the old generation.
	if s.manager != nil && s.manager.hasPending() {
		return
	}
	if s.stopProbes != nil {
		s.stopProbes() // Cancel read-only probes, never an accepted mutation.
		s.stopProbes = nil
	}
	s.manager, s.control, s.engines = nil, nil, nil
	if configured {
		m := newServices(cfg, s.measure)
		m.catalogChanged = s.catalogChanged
		s.manager = m
		_, s.control = controlv1connect.NewHardwareControlServiceHandler(&controlService{manual: m, role: s.role, validator: s.validator})
		s.engines = []engineAnnouncement{}
		probeCtx, stop := context.WithCancel(ctx)
		s.stopProbes = stop
		for i, service := range cfg.Services {
			if service.IsLLM {
				s.engines = append(s.engines, engineAnnouncement{ID: service.ID, Name: service.Name})
			}
			go m.watch(probeCtx, i)
		}
		log.Printf("engine service config applied (%d services)", len(cfg.Services))
	} else {
		log.Print("engine service config removed; service control disabled")
	}
	s.notifyLocked()
}

// Each open pairing observes this broadcast and republishes its capabilities.
func (s *serviceRuntime) notifyLocked() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *serviceRuntime) watch(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.reload(ctx)
		case <-s.catalogChanged:
			s.mu.Lock()
			s.notifyLocked()
			s.mu.Unlock()
		}
	}
}

func (s *serviceRuntime) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	handler := s.fallback
	if s.manager != nil {
		handler = s.manager
	}
	s.mu.RUnlock()
	// Hold the generation, not the lock, across the full inference request.
	if handler == nil {
		http.Error(w, "inference unavailable", http.StatusServiceUnavailable)
		return
	}
	handler.ServeHTTP(w, r)
}

func (s *serviceRuntime) serveControl(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.control == nil {
		http.NotFound(w, r)
		return
	}
	s.control.ServeHTTP(w, r)
}
