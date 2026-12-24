package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
)

func enginePlatform() string {
	switch runtime.GOOS {
	case "darwin":
		return "macOS"
	case "windows":
		return "Windows"
	}
	return "Linux"
}

// Device settings are independent of every upstream, including the first one.
type runtimeConfig struct {
	Name        string `json:"name"`
	Memory      string `json:"memory"`
	MonitorOnly bool   `json:"monitorOnly"`
	Services    string `json:"services,omitempty"`
}

func desktopLANAddress(origin string) (string, error) {
	ip := os.Getenv("HUB_ENGINE_LAN_ADDRESS")
	if ip == "" {
		u, err := url.Parse(origin)
		if err != nil {
			return "", err
		}
		c, err := net.DialTimeout("udp4", net.JoinHostPort(u.Hostname(), "443"), 5*time.Second)
		if err != nil {
			return "", err
		}
		defer c.Close()
		ip = c.LocalAddr().(*net.UDPAddr).IP.String()
	}
	addr, err := netip.ParseAddr(ip)
	if err != nil || !addr.Is4() || !addr.IsPrivate() {
		return "", errors.New("set HUB_ENGINE_LAN_ADDRESS to a local RFC 1918 address")
	}
	return addr.String(), nil
}

type installContext struct{ EnrollmentID, HubInstanceID, LoginURL string }

var enrollmentIDPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func registrationContext(origin, token string) (installContext, error) {
	var result installContext
	if !validLANOrigin(origin) || !installTokenPattern.MatchString(token) {
		return result, errors.New("use the TOKEN from Admin → Engine Enrollment")
	}
	request, err := http.NewRequest(http.MethodPost, origin+"/engine/enroll/context", nil)
	if err != nil {
		return result, err
	}
	request.Header.Set("Authorization", "Bearer "+token)
	client := http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		return result, err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return result, fmt.Errorf("registration refused (HTTP %d); generate a fresh command in Admin → Engine Enrollment if expired or used", response.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(response.Body, 4096)).Decode(&result) != nil || !enrollmentIDPattern.MatchString(result.EnrollmentID) || (result.HubInstanceID == "") != (result.LoginURL == "") {
		return result, errors.New("invalid registration context")
	}
	return result, nil
}

func configureRuntime(root string, stage bool) error {
	if !privateDir(root) {
		return errors.New("expected a private engine installation directory")
	}
	path := filepath.Join(root, "runtime.json")
	var cfg runtimeConfig
	data, err := readPrivate(path, 16384)
	if stage && os.IsNotExist(err) {
		hostname, err := os.Hostname()
		if err != nil {
			return err
		}
		if runtime.GOOS == "linux" {
			hostname, _, _ = strings.Cut(hostname, ".")
		}
		cfg = runtimeConfig{Name: env("HUB_ENGINE_DEVICE_NAME", hostname), Memory: memoryArchitecture(), Services: os.Getenv("HUB_ENGINE_SERVICES_CONFIG"), MonitorOnly: os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1"}
		if err := importLegacy(root, &cfg); err != nil {
			return err
		}
	} else if err != nil || json.Unmarshal(data, &cfg) != nil {
		return errors.New("cannot read private runtime.json; inspect the engine installation before retrying")
	}
	if strings.TrimSpace(cfg.Name) == "" || (cfg.Memory != "host-only" && cfg.Memory != "unified") {
		return errors.New("invalid engine name or memory architecture")
	}
	pairs := filepath.Join(root, "pairings")
	if stage {
		if err := os.MkdirAll(pairs, 0700); err != nil {
			return err
		}
		if data == nil {
			body, err := json.Marshal(cfg)
			if err != nil {
				return err
			}
			if err := writePrivate(path, body); err != nil {
				return err
			}
		}
	}
	if !privateDir(pairs) {
		return errors.New("expected private engine pairings")
	}
	services := valueOr(cfg.Services, filepath.Join(root, "engine-services.json"))
	worker := "0"
	if cfg.MonitorOnly {
		worker = "1"
	}
	for k, v := range map[string]string{"HUB_ENGINE_DEVICE_NAME": cfg.Name, "HUB_ENGINE_SERVICES_CONFIG": services, "HARDWARE_MEMORY_ARCHITECTURE": cfg.Memory, "HUB_ENGINE_MONITOR_ONLY": worker, "HUB_ENGINE_PAIRINGS_DIR": pairs} {
		if err := os.Setenv(k, v); err != nil {
			return err
		}
	}
	return nil
}

func runtimeCommand(action string) {
	exe, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	root := filepath.Dir(exe)
	if action == "runtime-run" {
		if err := configureRuntime(root, false); err != nil {
			log.Fatal(err)
		}
		return
	}
	origin := os.Getenv("HUB_ENGINE_HUB_URL")
	token := os.Getenv("TOKEN")
	ctx, err := registrationContext(origin, token)
	if err != nil {
		log.Fatal(err)
	}
	if action == "runtime-check" {
		return
	}
	unlock, err := tryPairingLock(root)
	if err != nil {
		log.Fatal(err)
	}
	defer unlock()
	stage := action == "runtime-stage"
	if err := configureRuntime(root, stage); err != nil {
		log.Fatal(err)
	}
	for k, v := range map[string]string{"HUB_ENGINE_HUB_INSTANCE_ID": ctx.HubInstanceID, "HUB_HEADSCALE_LOGIN_URL": ctx.LoginURL, "HUB_ENGINE_ENROLLMENT_ID": ctx.EnrollmentID, "HUB_ENGINE_ENROLL_TOKEN": token} {
		if err := os.Setenv(k, v); err != nil {
			log.Fatal(err)
		}
	}
	worker := os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1"
	if ctx.HubInstanceID != "" {
		runManagedInstallCLI(stage)
	} else if !stage {
		if err := joinLAN(root, origin, token, os.Getenv("HUB_ENGINE_DEVICE_NAME"), worker); err != nil {
			log.Fatal(err)
		}
	} else if !worker {
		if _, err := desktopLANAddress(origin); err != nil {
			log.Fatal(err)
		}
	}
	if !stage && !worker {
		path := servicesWatchPath()
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			fmt.Printf("Service menu not configured: give your LLM assistant %s/engine/services/SKILL.md on this host to create %s. Set deviceName there for an optional display name.\n", origin, path)
		}
	}
}
