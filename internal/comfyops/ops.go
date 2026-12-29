// Package comfyops implements the private ComfyUI operations API. It never listens on a port.
package comfyops

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"
)

type object map[string]any
type service struct {
	root, models, origin string
	restart              func(context.Context) error
	mu                   sync.Mutex
	jobs                 map[string]*download
	slots                chan struct{}
}

func New(root, models, origin string, restart func(context.Context) error) http.Handler {
	s := &service{root: root, models: models, origin: origin, restart: restart, jobs: map[string]*download{}, slots: make(chan struct{}, 5)}
	m := http.NewServeMux()
	m.HandleFunc("GET /v1/status", s.status)
	m.HandleFunc("GET /v1/models", s.inventory)
	m.HandleFunc("POST /v1/models/delete", s.changeModel)
	m.HandleFunc("POST /v1/models/download", s.changeModel)
	m.HandleFunc("GET /v1/models/downloads", s.downloads)
	m.HandleFunc("GET /v1/models/download/{id}", s.downloads)
	m.HandleFunc("POST /v1/models/download/{id}/cancel", s.downloads)
	if root != "" {
		m.HandleFunc("GET /v1/plugins", s.plugins)
		m.HandleFunc("POST /v1/plugins/actions", s.action)
	}
	return m
}
func reply(w http.ResponseWriter, code int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(value)
}
func fail(w http.ResponseWriter, code int, message string) { reply(w, code, object{"error": message}) }
func input(r *http.Request, v any) bool {
	b, e := io.ReadAll(io.LimitReader(r.Body, 65537))
	return e == nil && len(b) <= 65536 && json.Unmarshal(b, v) == nil
}

var local = &http.Client{Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (s *service) read(ctx context.Context, path string) object {
	req, e := http.NewRequestWithContext(ctx, "GET", s.origin+path, nil)
	if e != nil {
		return nil
	}
	res, e := local.Do(req)
	if e != nil {
		return nil
	}
	defer res.Body.Close()
	var v object
	if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 16<<20)).Decode(&v) != nil {
		return nil
	}
	return v
}
func (s *service) status(w http.ResponseWriter, r *http.Request) {
	stats := s.read(r.Context(), "/system_stats")
	if stats == nil {
		stats = object{"error": "unreachable"}
	} else {
		stats = object{"healthy": true}
	}
	queue := object{}
	for key, value := range s.read(r.Context(), "/queue") {
		if rows, ok := value.([]any); ok {
			queue[key] = len(rows)
		}
	}
	reply(w, 200, object{"version": "1", "sampledAt": time.Now().UnixMilli(), "maintenance": pluginLock.Load(), "comfyui": object{"systemStats": stats, "queue": queue}})
}
