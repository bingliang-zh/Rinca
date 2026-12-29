package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/bingliang-zh/Rinca/internal/comfyops"
)

func (m *serviceManager) addMedia(s localService) {
	origin := fmt.Sprintf("http://127.0.0.1:%d", s.port)
	target, _ := url.Parse(origin)
	proxy := &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(target)
		for _, key := range []string{"Authorization", "Cookie", "X-Api-Key", "Origin", "Referer", "Proxy-Authorization"} {
			p.Out.Header.Del(key)
		}
	}, ModifyResponse: func(r *http.Response) error {
		r.Header.Del("Set-Cookie")
		if r.StatusCode >= 300 && r.StatusCode < 400 && r.StatusCode != 304 {
			return errors.New("local redirects disabled")
		}
		return nil
	}}
	m.gateways[s.ID] = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.Kind == "breeze-tts" && !(r.Method == "GET" && r.URL.Path == "/health" || r.Method == "POST" && r.URL.Path == "/v1/audio/speech") {
			http.NotFound(w, r)
			return
		}
		if strings.Contains(r.URL.Path, "\\") || strings.Contains("/"+r.URL.Path+"/", "/../") || r.Method == "CONNECT" {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
	enabled := s.Kind == "comfyui" && (s.Ops == nil || *s.Ops) && (s.RootDir != "" || s.ModelsDir != "")
	if enabled {
		models := s.ModelsDir
		if models == "" {
			models = filepath.Join(s.RootDir, "models")
		}
		m.ops[s.ID] = comfyops.New(s.RootDir, models, origin, func(ctx context.Context) error {
			for _, action := range []string{"stop", "start"} {
				if err := localCommand(ctx, s.Commands[action]).Run(); err != nil {
					return err
				}
			}
			return nil
		})
	}
	m.media = append(m.media, mediaAnnouncement{engineAnnouncement{s.ID, s.Name}, s.Kind, enabled})
}
