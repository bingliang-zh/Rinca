package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync/atomic"
	"testing"
)

func TestHubLinkRoutesOnlyItsOwnVerifiedAddressAndDoesNotFollowRedirects(t *testing.T) {
	var destinationHits atomic.Int32
	device := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		destinationHits.Add(1)
		if r.URL.Path == "/v1/models" && r.URL.Query().Get("limit") == "1" && r.Header.Get("Authorization") == "Bearer fixture" {
			_, _ = io.WriteString(w, "fixture models")
			return
		}
		if r.URL.Path == "/services/comfyui/" && r.Header.Get("Authorization") == "Bearer fixture" {
			_, _ = io.WriteString(w, "fixture comfyui index")
			return
		}
		if r.URL.Path == "/metrics" {
			http.Redirect(w, r, "http://192.168.1.4/metrics", http.StatusTemporaryRedirect)
			return
		}
		http.Error(w, "unexpected request", 400)
	}))
	defer device.Close()
	var dials atomic.Int32
	handler := hubLinkHandler("hub-a", func(ctx context.Context, addr netip.AddrPort) (net.Conn, error) {
		dials.Add(1)
		if addr.String() != "100.64.0.1:8192" {
			t.Errorf("unexpected Tailnet destination: %s", addr)
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp", device.Listener.Addr().String())
	})
	link := httptest.NewServer(handler)
	defer link.Close()
	call := func(suffix string, expected int) {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, link.URL+suffix, nil)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer fixture")
		res, err := (&http.Client{CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil || res.StatusCode != expected {
			t.Fatalf("%s: got %d %s, want %d (%v)", suffix, res.StatusCode, body, expected, err)
		}
		if expected == 200 && !strings.Contains(string(body), "fixture ") {
			t.Fatalf("unexpected linked response: %s", body)
		}
		if res.Header.Get("Location") != "" {
			t.Fatal("link forwarded a redirect")
		}
	}
	call("/__engine_link/hub-b/100.64.0.1/v1/models", 404)
	call("/__engine_link/hub-a/192.168.1.1/v1/models", 404)
	call("/__engine_link/hub-a/100.64.0.1:8080/v1/models", 404)
	call("/__engine_link/hub-a/100.64.0.1/v1%2fmodels", 404)
	call("/__engine_link/hub-a/100.64.0.1/", 404)
	call("/__engine_link/hub-a/100.64.0.1/services/comfyui//", 404)
	call("/__engine_link/hub-a/100.64.0.1/services/../etc", 404)
	if dials.Load() != 0 {
		t.Fatal("rejected inputs reached the transport")
	}
	call("/__engine_link/hub-a/100.64.0.1/v1/models?limit=1", 200)
	call("/__engine_link/hub-a/100.64.0.1/services/comfyui/", 200)
	call("/__engine_link/hub-a/100.64.0.1/metrics", 502)
	if destinationHits.Load() != 3 {
		t.Fatal("unexpected upstream request count")
	}
}
