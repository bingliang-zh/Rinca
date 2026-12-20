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

func TestManagedEnrollmentRecoversAnAcceptedRequestWithNoReply(t *testing.T) {
	var mu sync.Mutex
	var receipt string
	available := false
	posts := 0
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method == http.MethodPost && r.URL.Path == "/device-compat/enroll" {
			posts++
			var submitted enrollTarget
			if json.NewDecoder(r.Body).Decode(&submitted) != nil || submitted.Hardware == nil || len(submitted.RegistrationReceipt) != 43 {
				t.Error("managed enrollment did not send a scoped receipt")
			}
			receipt = submitted.RegistrationReceipt
			w.WriteHeader(502) // Hub committed, but ingress failed before forwarding its reply.
			return
		}
		if r.Method == http.MethodGet && r.URL.Path == "/device-compat/status" && available && receipt != "" && r.Header.Get("Authorization") == "Bearer "+receipt {
			w.WriteHeader(204)
			return
		}
		w.WriteHeader(503)
	}))
	defer hub.Close()
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(t.TempDir(), "state"), Profile: "spark",
		Token: "install-secret", Hardware: &enrollHardware{MonitorToken: "monitor-secret"}}
	if _, err := Enroll(target); err == nil {
		t.Fatal("lost reply and unavailable status must not be reported as success")
	}
	checkpoint := target.StateFile + ".pending"
	contents, err := os.ReadFile(checkpoint)
	if err != nil || strings.Contains(string(contents), target.Token) || strings.Contains(string(contents), target.Hardware.MonitorToken) {
		t.Fatal("missing checkpoint or leaked playload credentials")
	}
	if info, err := os.Stat(checkpoint); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("checkpoint permissions: %v, %v", info, err)
	}
	mu.Lock()
	available = true
	mu.Unlock()
	wrong := target
	wrong.Token = "a-different-install-secret"
	if _, err := Enroll(wrong); err == nil {
		t.Fatal("another installation must not resume this receipt")
	}
	if !recoverAcceptedEnrollment(target) {
		t.Fatal("startup could not recover the already accepted request")
	}
	verified, err := VerifyEnrollment(target)
	if err != nil || !verified {
		t.Fatalf("VerifyEnrollment = %v, %v", verified, err)
	}
	mu.Lock()
	defer mu.Unlock()
	if posts != 1 {
		t.Fatalf("expected a single registration POST, got %d", posts)
	}
	if _, err := os.Stat(checkpoint); !os.IsNotExist(err) {
		t.Fatal("checkpoint was not removed after recovery")
	}
}

func TestEnrollmentKeepsCompatAndInferenceCredentialsSeparate(t *testing.T) {
	const registrationToken = "compat-registration-credential"
	const dataToken = "inference-credential"
	calls := 0
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		switch r.URL.Path {
		case "/device-compat/enroll":
			var request enrollTarget
			if err := json.NewDecoder(r.Body).Decode(&request); err != nil || request.DataPlane.Token != dataToken || request.Hostname != "actual-host" || request.Profile != "spark" {
				t.Errorf("unexpected registration: %+v, %v", request, err)
			}
			_ = json.NewEncoder(w).Encode(enrollState{RegistrationToken: registrationToken})
		case "/device-compat/status":
			if r.Header.Get("Authorization") != "Bearer "+registrationToken {
				t.Error("status check did not use the Compat registration credential")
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
	target := enrollTarget{HubURL: hub.URL, StateFile: filepath.Join(dir, "missing", "state.json"), Hostname: "actual-host", Platform: "Linux"}
	target.DataPlane.Token = dataToken
	if _, err := Enroll(target); err == nil || !strings.Contains(err.Error(), "DEVICE_COMPAT_HOST") || calls != 0 {
		t.Fatalf("enrollment must require a local profile: %v, calls=%d", err, calls)
	}
	target.Profile = "spark"
	if _, err := Enroll(target); err == nil || calls != 0 {
		t.Fatalf("enrollment must not consume token without a writable state dir: %v, calls=%d", err, calls)
	}
	target.StateFile = filepath.Join(dir, "state.json")
	if accepted, err := Enroll(target); err != nil || accepted != registrationToken {
		t.Fatalf("Enroll = %q, %v", accepted, err)
	}
	verified, err := VerifyEnrollment(target)
	if err != nil || !verified {
		t.Fatalf("VerifyEnrollment = %v, %v", verified, err)
	}
	info, err := os.Stat(target.StateFile)
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("state permissions: %v, %v", info, err)
	}
	contents, err := os.ReadFile(target.StateFile)
	if err != nil || strings.Contains(string(contents), dataToken) {
		t.Fatal("inference credential must not be stored in the Compat state file")
	}
}
