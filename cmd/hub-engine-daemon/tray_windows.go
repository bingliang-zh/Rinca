//go:build traygui

package main

import (
	"context"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"

	"github.com/bingliang-zh/Rinca/internal/wintray"
)

func init() {
	hostRuntime = func(serve func(context.Context) error) error {
		file, err := os.OpenFile(filepath.Join(filepath.Dir(os.Getenv("HUB_ENGINE_PAIRINGS_DIR")), "engine.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			return err
		}
		defer file.Close()
		log.SetOutput(file)
		status := &engineStatus{dials: make(map[string]*engineDial)}
		err = wintray.Run(wintray.App{
			Class: "RincaEngineTray", Title: "Rinca Engine", Icon: wintray.Engine,
			Status: status.snapshot, Reconnect: status.reconnect,
			Serve: func(ctx context.Context) error { return serve(context.WithValue(ctx, observerKey{}, status)) },
		})
		if err != nil {
			log.Print(err)
		}
		return err
	}
}

type engineDial struct {
	wintray.Hub
	cancel context.CancelFunc
}
type engineStatus struct {
	mu    sync.Mutex
	dials map[string]*engineDial
}

func (s *engineStatus) begin(key, origin string, cancel context.CancelFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dials[key] = &engineDial{wintray.Hub{Name: origin}, cancel}
}
func (s *engineStatus) remove(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.dials, key)
}
func (s *engineStatus) online(key string, online bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if d := s.dials[key]; d != nil {
		d.Online = online
	}
	if online {
		log.Print("Engine hub connected")
	}
}
func (s *engineStatus) snapshot() []wintray.Hub {
	s.mu.Lock()
	defer s.mu.Unlock()
	var hubs []wintray.Hub
	for _, d := range s.dials {
		hubs = append(hubs, d.Hub)
	}
	sort.Slice(hubs, func(i, j int) bool { return hubs[i].Name < hubs[j].Name })
	return hubs
}
func (s *engineStatus) reconnect() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, d := range s.dials {
		d.cancel()
	}
}
