package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestLANPairingsIndependentAndIdempotent(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HUB_ENGINE_LAN_ADDRESS", "192.168.1.41")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	live := newLANRuntime(root, "192.168.1.41", false)
	go live.watch(ctx, compatSurfaces{}, nil)
	status := http.StatusNoContent
	posts := 0
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/engine/status":
			w.WriteHeader(status)
		case "/engine/enroll":
			posts++
			w.Write([]byte(`{"device_token":"` + strings.Repeat("d", 43) + `"}`))
		default:
			w.WriteHeader(503)
		}
	})
	a := httptest.NewServer(handler)
	defer a.Close()
	b := httptest.NewServer(handler)
	defer b.Close()
	token := strings.Repeat("a", 22)
	join := func(origin string) {
		t.Helper()
		if err := joinLAN(root, origin, token, "test", false); err != nil {
			t.Fatal(err)
		}
	}
	join(a.URL)
	join(b.URL)
	join(a.URL)
	if posts != 2 {
		t.Fatal("re-enrolled a valid upstream")
	}
	status = 503
	if err := joinLAN(root, a.URL, token, "test", false); err == nil {
		t.Fatal("treated unreachable Hub as retired")
	}
	waitKeys := func(n int) []string {
		t.Helper()
		for end := time.Now().Add(4 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
			if keys := live.tokens(live.primary); len(keys) == n {
				return keys
			}
		}
		t.Fatalf("wanted %d LAN keys", n)
		return nil
	}
	keys := waitKeys(2)
	if keys[0] == keys[1] || len(live.tokens("10.0.0.1")) != 0 {
		t.Fatal("LAN keys crossed bindings")
	}
	slot, err := readLANSlot(filepath.Join(root, "pairings", "lan-"+lanID(a.URL)))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(slot.stateFile); err != nil {
		t.Fatal(err)
	}
	if waitKeys(1)[0] == slot.DataToken {
		t.Fatal("retired credential still served")
	}
	token = strings.Repeat("b", 22)
	join(a.URL)
	waitKeys(2)
	if posts != 3 {
		t.Fatal("expected one fresh enrollment")
	}
}
