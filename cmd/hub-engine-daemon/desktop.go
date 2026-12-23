package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/devicecompat"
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
	LocalPort              int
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

func newDesktopConfig(managed bool) (desktopConfig, error) {
	hostname, err := os.Hostname()
	if err != nil {
		return desktopConfig{}, err
	}
	cfg := desktopConfig{
		Managed: managed, Name: env("HUB_ENGINE_DEVICE_NAME", hostname),
		Memory: "host-only", Services: os.Getenv("HUB_ENGINE_SERVICES_CONFIG"),
		MonitorOnly: os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1",
	}
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		cfg.Memory = "unified"
	}
	cfg.LocalPort, err = strconv.Atoi(env("HUB_ENGINE_LOCAL_PORT", "8080"))
	if err != nil || cfg.LocalPort < 1 || cfg.LocalPort > 65535 || cfg.LocalPort == 8192 {
		return cfg, errors.New("invalid HUB_ENGINE_LOCAL_PORT")
	}
	if !cfg.MonitorOnly {
		if cfg.Services != "" {
			if _, err := readServices(cfg.Services, cfg.Memory == "unified"); err != nil {
				return cfg, err
			}
		} else if !devicecompat.NewEngine(cfg.LocalPort).Discover(context.Background()) {
			if os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "0" {
				return cfg, errors.New("local engine is not ready")
			}
			cfg.MonitorOnly = true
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
		cfg, err = newDesktopConfig(managed)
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
	if action != "desktop-run" && (cfg.Managed != managed || !managed && (cfg.Hub != os.Getenv("HUB_ENGINE_HUB_URL") || cfg.Fingerprint != sha256.Sum256([]byte(token)))) {
		return errors.New("existing desktop installation belongs to a different enrollment")
	}
	settings := map[string]string{
		"HUB_ENGINE_HOST": "desktop", "HUB_ENGINE_PORT": "8192",
		"HUB_ENGINE_DEVICE_NAME":       cfg.Name,
		"HUB_ENGINE_MONITOR_ONLY":      "0",
		"HUB_ENGINE_SERVICES_CONFIG":   cfg.Services,
		"HUB_ENGINE_LOCAL_PORT":        strconv.Itoa(cfg.LocalPort),
		"HARDWARE_MEMORY_ARCHITECTURE": cfg.Memory,
		"HUB_ENGINE_PAIRINGS_DIR":      "",
		"HUB_ENGINE_CONTROL_AVAILABLE": "0",
	}
	if cfg.MonitorOnly {
		settings["HUB_ENGINE_MONITOR_ONLY"] = "1"
		if stage {
			log.Print("Installing monitor-only; no inference listener")
		}
	} else if cfg.Services != "" {
		settings["HUB_ENGINE_CONTROL_AVAILABLE"] = "1"
	}
	if cfg.Managed {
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

func desktopEngine() (*devicecompat.Engine, error) {
	port, err := strconv.Atoi(os.Getenv("HUB_ENGINE_LOCAL_PORT"))
	if err != nil || port < 1 || port > 65535 || port == 8192 {
		return nil, errors.New("invalid desktop engine port")
	}
	engine := devicecompat.NewEngine(port)
	go func() {
		for {
			engine.Discover(context.Background())
			time.Sleep(5 * time.Second)
		}
	}()
	return engine, nil
}
