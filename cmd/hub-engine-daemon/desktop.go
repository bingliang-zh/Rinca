package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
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

// The login service reads only local settings. In particular, the one-time
// installer token never enters the service definition or runtime file.
type desktopConfig struct {
	Managed                bool
	Name, Services, Memory string
	MonitorOnly            bool
	// Plain LAN installations have a single Hub and a replayable checkpoint.
	Hub, Bind   string
	Fingerprint [32]byte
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

func desktopServicesPath(root string) string { return filepath.Join(root, "engine-services.json") }

func (cfg desktopConfig) servicesPath(root string) (string, error) {
	if cfg.MonitorOnly || cfg.Services != "" {
		return cfg.Services, nil
	}
	return existingServicesConfig(desktopServicesPath(root))
}

func desktopServicesHint(root, origin string) string {
	if os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1" || os.Getenv("HUB_ENGINE_SERVICES_CONFIG") != "" {
		return ""
	}
	return fmt.Sprintf("Service menu not configured: give your LLM assistant %s/engine/services/SKILL.md on this host to create %s. Set deviceName there for an optional display name.", strings.TrimRight(origin, "/"), desktopServicesPath(root))
}

func newDesktopConfig(root string, managed bool) (desktopConfig, error) {
	hostname, err := os.Hostname()
	if err != nil {
		return desktopConfig{}, err
	}
	cfg := desktopConfig{
		Managed: managed, Name: env("HUB_ENGINE_DEVICE_NAME", hostname),
		Memory: memoryArchitecture(), Services: os.Getenv("HUB_ENGINE_SERVICES_CONFIG"),
		MonitorOnly: os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1",
	}
	if cfg.Memory != "host-only" && cfg.Memory != "unified" {
		return cfg, errors.New("invalid HARDWARE_MEMORY_ARCHITECTURE")
	}
	if !cfg.MonitorOnly {
		services, err := cfg.servicesPath(root)
		if err != nil {
			return cfg, err
		}
		if services != "" {
			if _, err := readServices(services, cfg.Memory == "unified"); err != nil {
				return cfg, err
			}
		}
	}
	if !managed {
		cfg.Hub = os.Getenv("HUB_ENGINE_HUB_URL")
		cfg.Fingerprint = sha256.Sum256([]byte(os.Getenv("HUB_ENGINE_ENROLL_TOKEN")))
		if !cfg.MonitorOnly {
			cfg.Bind, err = desktopLANAddress(cfg.Hub)
		}
	}
	return cfg, err
}

func ensureDesktopSecret(path string) error {
	b, err := readPrivate(path, 512)
	if os.IsNotExist(err) {
		var key [32]byte
		if _, err := rand.Read(key[:]); err != nil {
			return err
		}
		return writePrivate(path, []byte(base64.RawURLEncoding.EncodeToString(key[:])))
	}
	if err != nil {
		return err
	}
	if !credentialPattern.Match(b) {
		return errors.New("invalid desktop credential")
	}
	return nil
}

func configureDesktop(root, action string) error {
	if !privateDir(root) {
		return errors.New("desktop installation needs a private directory")
	}
	stage := action == "desktop-stage"
	managed := os.Getenv("HUB_ENGINE_HUB_INSTANCE_ID") != ""
	token := os.Getenv("HUB_ENGINE_ENROLL_TOKEN")
	if action != "desktop-run" && (len(token) != 43 || !credentialPattern.MatchString(token) || os.Getenv("HUB_ENGINE_HUB_URL") == "") {
		return errors.New("missing desktop enrollment context")
	}
	path := filepath.Join(root, "runtime.json")
	var cfg desktopConfig
	data, err := readPrivate(path, 16384)
	if stage && os.IsNotExist(err) {
		cfg, err = newDesktopConfig(root, managed)
		if err != nil {
			return err
		}
		data, err = json.Marshal(cfg)
		if err != nil {
			return err
		}
		if err := writePrivate(path, data); err != nil {
			return err
		}
	} else if err != nil || json.Unmarshal(data, &cfg) != nil {
		return errors.New("invalid desktop runtime settings")
	}
	// Keep the original runtime settings; an additional enrollment only
	// configures the short-lived installer, never the scheduled task.
	additionalLAN := action != "desktop-run" && !managed && (cfg.Managed || cfg.Hub != os.Getenv("HUB_ENGINE_HUB_URL") || cfg.Fingerprint != sha256.Sum256([]byte(token)))
	services := cfg.Services
	if !cfg.MonitorOnly {
		if action == "desktop-run" {
			// Watch the path even when missing or currently unreadable.
			if services == "" {
				services = desktopServicesPath(root)
			}
		} else {
			services, err = cfg.servicesPath(root)
			if err != nil {
				return err
			}
		}
	}
	settings := map[string]string{
		"HUB_ENGINE_PORT":              "8192",
		"HUB_ENGINE_DEVICE_NAME":       cfg.Name,
		"HUB_ENGINE_MONITOR_ONLY":      "0",
		"HUB_ENGINE_SERVICES_CONFIG":   services,
		"HARDWARE_MEMORY_ARCHITECTURE": cfg.Memory,
		"HUB_ENGINE_PAIRINGS_DIR":      "",
		"HUB_ENGINE_ADDITIONAL_LAN":    "",
	}
	if cfg.MonitorOnly {
		settings["HUB_ENGINE_MONITOR_ONLY"] = "1"
		if stage {
			log.Print("Installing monitor-only; no inference listener")
		}
	}
	if additionalLAN {
		settings["HUB_ENGINE_ADDITIONAL_LAN"] = "1"
	} else if (action == "desktop-run" && cfg.Managed) || (action != "desktop-run" && managed) {
		dir := filepath.Join(root, "pairings")
		if stage {
			if err := os.MkdirAll(dir, 0700); err != nil {
				return err
			}
		}
		settings["HUB_ENGINE_PAIRINGS_DIR"] = dir
	} else {
		settings["HUB_ENGINE_HUB_URL"] = cfg.Hub
		settings["HUB_ENGINE_BIND"] = cfg.Bind
		if !cfg.MonitorOnly {
			settings["HUB_ENGINE_PUBLIC_URL"] = "http://" + cfg.Bind + ":8192"
		}
		settings["HUB_ENGINE_ENROLL_STATE_FILE"] = filepath.Join(root, "enrollment.json")
		settings["HUB_ENGINE_ENROLL_PROOF_FILE"] = filepath.Join(root, "continuation-token")
		settings["HUB_ENGINE_TOKEN_FILE"] = filepath.Join(root, "data-token")
		if stage {
			for _, key := range []string{"HUB_ENGINE_ENROLL_PROOF_FILE", "HUB_ENGINE_TOKEN_FILE"} {
				if err := ensureDesktopSecret(settings[key]); err != nil {
					return err
				}
			}
		}
	}
	for k, v := range settings {
		if err := os.Setenv(k, v); err != nil {
			return err
		}
	}
	return nil
}

func desktopCommand(action string) {
	exe, err := os.Executable()
	if err != nil {
		log.Fatal(err)
	}
	root := filepath.Dir(exe)
	if action != "desktop-run" {
		unlock, err := tryPairingLock(root)
		if err != nil {
			log.Fatal(err)
		}
		defer unlock()
	}
	if err := configureDesktop(root, action); err != nil {
		log.Fatal(err)
	}
	if action == "desktop-run" {
		return
	}
	if action == "desktop-enroll" {
		if hint := desktopServicesHint(root, os.Getenv("HUB_ENGINE_HUB_URL")); hint != "" {
			// Print only after the selected LAN or managed enrollment succeeds.
			defer fmt.Println(hint)
		}
	}
	if os.Getenv("HUB_ENGINE_ADDITIONAL_LAN") == "1" {
		if action == "desktop-enroll" {
			if err := lanCommand([]string{"lan-enroll"}); err != nil {
				log.Fatal(err)
			}
		}
		return
	}
	if os.Getenv("HUB_ENGINE_PAIRINGS_DIR") != "" {
		runManagedInstallCLI(action == "desktop-stage")
		return
	}
	// Unlike managed enrollment there is no Tailnet address to wait for.
	// Require the newly launched LAN process to initialize before redeeming.
	ready := filepath.Join(root, "lan-ready")
	if action == "desktop-stage" {
		if err := os.Remove(ready); err != nil && !os.IsNotExist(err) {
			log.Fatal(err)
		}
		return
	}
	for deadline := time.Now().Add(30 * time.Second); time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
		if _, err := readPrivate(ready, 16); err == nil {
			runEnrollCLI()
			return
		}
	}
	log.Fatal("desktop service did not start; enrollment not submitted")
}

func signalDesktopReady() {
	if len(os.Args) < 2 || os.Args[1] != "desktop-run" {
		return
	}
	root := filepath.Dir(os.Getenv("HUB_ENGINE_ENROLL_STATE_FILE"))
	if err := writePrivate(filepath.Join(root, "lan-ready"), []byte("ready")); err != nil {
		log.Fatal(err)
	}
}
