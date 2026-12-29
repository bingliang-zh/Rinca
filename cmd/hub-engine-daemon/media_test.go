package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMediaKind(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" || r.URL.Path != "/health" {
			t.Error("unexpected forwarding")
		}
		w.WriteHeader(204)
	}))
	defer upstream.Close()
	cfg, err := parseServices([]byte(fmt.Sprintf(`{"version":1,"services":[{"id":"speech","name":"Speech","kind":"breeze-tts","endpoint":%q,"commands":{"start":"true","stop":"true","status":"true"}}]}`, upstream.URL)), false)
	if err != nil {
		t.Fatal(err)
	}
	m := newServices(cfg, nil)
	if len(m.engines) != 0 {
		t.Fatal("unexpected LLM")
	}
	for path, code := range map[string]int{"/services/speech/health": 204, "/services/speech/other": 404, "/services/speech/ops/v1/models": 404} {
		req := httptest.NewRequest("GET", path, nil)
		req.Header.Set("Authorization", "Bearer pair")
		req.Header.Set("Cookie", "session=1")
		w := httptest.NewRecorder()
		m.ServeHTTP(w, req)
		if w.Code != code {
			t.Errorf("%s: %d", path, w.Code)
		}
	}
}
