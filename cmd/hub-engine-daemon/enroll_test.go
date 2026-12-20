package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestEnrollStoresTheHubGeneratedDeviceToken(t *testing.T) {
	const deviceToken = "0123456789012345678901234567890123456789abc"
	const dataToken = "inference-credential"
	var submitted enrollTarget
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/engine/enroll":
			if err := json.NewDecoder(r.Body).Decode(&submitted); err != nil {
				t.Errorf("unreadable enrollment body: %v", err)
			}
			if submitted.DataPlane.Token != dataToken || submitted.Hostname != "actual-host" || submitted.Profile != "spark" {
				t.Errorf("unexpected registration: %+v", submitted)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]string{"device_token": deviceToken})
		case "/engine/status":
			if r.Header.Get("Authorization") != "Bearer "+deviceToken {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.WriteHeader(http.StatusNoContent)
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer hub.Close()
	dir := t.TempDir()
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(dir, "state.json"), Hostname: "actual-host", Platform: "Linux", Profile: "spark"}
	target.DataPlane.Token = dataToken
	accepted, err := Enroll(target)
	if err != nil || accepted != deviceToken {
		t.Fatalf("Enroll = %q, %v", accepted, err)
	}
	if verified, err := VerifyEnrollment(target); err != nil || !verified {
		t.Fatalf("VerifyEnrollment = %v, %v", verified, err)
	}
	info, err := os.Stat(target.StateFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("state permissions: %v, %v", info, err)
	}
	contents, err := os.ReadFile(target.StateFile)
	if err != nil || strings.Contains(string(contents), dataToken) {
		t.Fatal("the inference credential must not be stored in the daemon state file")
	}
	if !strings.Contains(string(contents), deviceToken) {
		t.Fatal("the device token must persist for the dialed connection")
	}
}

func TestEnrollRejectsMissingOrOversizedDeviceToken(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"device_token":"too-short"}`))
	}))
	defer hub.Close()
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(t.TempDir(), "state.json"), Profile: "spark"}
	if _, err := Enroll(target); err == nil {
		t.Fatal("an invalid device token must not be accepted")
	}
	if _, err := os.Stat(target.StateFile); !os.IsNotExist(err) {
		t.Fatal("a failed enrollment must not write state")
	}
}

func TestEnrollRetriesReadinessBeforeConsumingTheToken(t *testing.T) {
	const deviceToken = "0123456789012345678901234567890123456789abc"
	var mu sync.Mutex
	posts := 0
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/engine/enroll" {
			http.NotFound(w, r)
			return
		}
		mu.Lock()
		posts++
		first := posts == 1
		mu.Unlock()
		if first {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": "device_readiness_failed"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]string{"device_token": deviceToken})
	}))
	defer hub.Close()
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(t.TempDir(), "state.json"), Profile: "spark"}
	if accepted, err := Enroll(target); err != nil || accepted != deviceToken {
		t.Fatalf("Enroll = %q, %v", accepted, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if posts != 2 {
		t.Fatalf("expected the readiness retry to reuse the token, got %d posts", posts)
	}
}

func TestEnrollmentRequiresAProfileBeforeConsumingTheToken(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		t.Error("enrollment must not POST before resolving a local profile")
	}))
	defer hub.Close()
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(t.TempDir(), "missing", "state.json"), Hostname: "actual-host", Platform: "Linux"}
	if _, err := Enroll(target); err == nil || !strings.Contains(err.Error(), "HUB_ENGINE_HOST") {
		t.Fatalf("enrollment must require a local profile: %v", err)
	}
	target.Profile = "spark"
	if _, err := Enroll(target); err == nil {
		t.Fatal("enrollment must not consume a token without a writable state dir")
	}
}

func TestAuthoritativeRevocationRetiresTheCredential(t *testing.T) {
	const deviceToken = "0123456789012345678901234567890123456789abc"
	dir := t.TempDir()
	target := enrollTarget{StateFile: filepath.Join(dir, "state.json")}
	if err := os.WriteFile(target.StateFile, []byte(`{"device_token":"`+deviceToken+`"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	// A transient failure (connection refused) is never authoritative.
	target.HubURL = "http://127.0.0.1:1"
	if enrolled, authoritative := verifyEnrollmentStatus(target); enrolled || authoritative {
		t.Fatal("a transport failure must not retire the stored credential")
	}
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/engine/status" && r.Header.Get("Authorization") == "Bearer "+deviceToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer hub.Close()
	target.HubURL = hub.URL
	if enrolled, authoritative := verifyEnrollmentStatus(target); enrolled || !authoritative {
		t.Fatal("an authoritative 401 must report revocation")
	}
	// A healthy Hub that confirms the credential keeps it.
	status := http.StatusNoContent
	recheck := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
	}))
	defer recheck.Close()
	target.HubURL = recheck.URL
	if enrolled, authoritative := verifyEnrollmentStatus(target); !enrolled || !authoritative {
		t.Fatal("a confirmed credential must report enrolled")
	}
	status = http.StatusServiceUnavailable
	if enrolled, authoritative := verifyEnrollmentStatus(target); enrolled || authoritative {
		t.Fatal("a 503 must not be treated as revocation")
	}
}
