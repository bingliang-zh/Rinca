package comfyops

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestModels(t *testing.T) {
	dir := t.TempDir()
	os.Mkdir(filepath.Join(dir, "ckpt"), 0700)
	os.WriteFile(filepath.Join(dir, "ckpt", "model"), []byte("model"), 0600)
	os.Symlink(t.TempDir(), filepath.Join(dir, "link"))
	h := New("", dir, "", nil)
	for _, tc := range []struct {
		method, path, body string
		status             int
	}{{"GET", "models", "", 200}, {"POST", "models/delete", `{"category":"..","filename":"model"}`, 400}, {"POST", "models/download", `{"category":"link","filename":"x","url":"https://huggingface.co/test"}`, 400}, {"POST", "models/delete", `{"category":"ckpt","filename":"model"}`, 200}} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(tc.method, "/v1/"+tc.path, strings.NewReader(tc.body)))
		if w.Code != tc.status || tc.method == "GET" && !strings.Contains(w.Body.String(), `"filename":"model"`) {
			t.Error(tc.path, w.Code, w.Body.String())
		}
	}
}
func TestPluginRollback(t *testing.T) {
	dir := t.TempDir()
	os.MkdirAll(filepath.Join(dir, "custom_nodes", "demo"), 0700)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(`{}`)) }))
	defer up.Close()
	h := New(dir, "", up.URL, func(context.Context) error { return nil })
	for _, action := range []string{"disable", "rollback"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/v1/plugins/actions", strings.NewReader(`{"packageId":"demo","action":"`+action+`"}`)))
		if w.Code != 200 {
			t.Fatal(action, w.Body.String())
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "custom_nodes", "demo")); err != nil {
		t.Fatal(err)
	}
}
