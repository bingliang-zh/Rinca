package main

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/bingliang-zh/Rinca/internal/privatefs"
	pb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	"github.com/go-json-experiment/json"
	"github.com/go-json-experiment/json/jsontext"
)

type servicesConfig struct {
	Version    int            `json:"version"`
	DeviceName *string        `json:"deviceName"`
	Headroom   budget         `json:"headroom"`
	Services   []localService `json:"services"`
}
type budget map[string]uint32
type localService struct {
	ID           string            `json:"id"`
	Name         string            `json:"name"`
	Kind         string            `json:"kind"`
	RootDir      string            `json:"rootDir"`
	ModelsDir    string            `json:"modelsDir"`
	Ops          *bool             `json:"ops"`
	IsLLM        bool              `json:"isLlm"`
	Endpoint     string            `json:"endpoint"`
	MemoryBudget budget            `json:"memoryBudget"`
	Commands     map[string]string `json:"commands"`
	port         int
}

var localOrigin = regexp.MustCompile(`^http://(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})/?$`)
var serviceID = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,47}$`)

func (b budget) valid(unified bool) bool {
	if b != nil && len(b) == 0 {
		return false
	}
	for k, n := range b {
		if n > 33554431 || k != "unifiedMiB" && k != "ramMiB" && k != "vramMiB" || (k == "unifiedMiB") != unified {
			return false
		}
	}
	return true
}
func (b budget) message() *pb.MemoryBudget {
	return &pb.MemoryBudget{RamMiB: b["ramMiB"], VramMiB: b["vramMiB"], UnifiedMiB: b["unifiedMiB"]}
}

func servicesWatchPath() string {
	if path := os.Getenv("HUB_ENGINE_SERVICES_CONFIG"); path != "" {
		return path
	}
	return privatefs.UserPath(".rinca/engine/engine-services.json")
}

func existingServicesConfig(path string) (string, error) {
	if path == "" {
		return "", nil
	}
	if _, err := os.Lstat(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	return path, nil
}

func readServices(path string, unified bool) (servicesConfig, error) {
	if !filepath.IsAbs(path) {
		return servicesConfig{}, errors.New("expected absolute services config path")
	}
	info, err := os.Lstat(path)
	if err != nil {
		return servicesConfig{}, err
	}
	if !info.Mode().IsRegular() || !trustedServiceConfig(path, info) || info.Size() > 1<<20 {
		return servicesConfig{}, errors.New("services config must be a regular file not writable by group or others")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return servicesConfig{}, err
	}
	return parseServices(data, unified)
}
func parseServices(data []byte, unified bool) (servicesConfig, error) {
	var cfg servicesConfig
	// Exact field names, unique keys and no nulls: a malformed budget must
	// not silently turn into an ungated start. Do not log command strings.
	if json.Unmarshal(data, &cfg, json.RejectUnknownMembers(true)) != nil ||
		cfg.Version != 1 || (len(cfg.Services) == 0 && cfg.DeviceName == nil) || len(cfg.Services) > 64 || !cfg.Headroom.valid(unified) {
		return cfg, errors.New("invalid services config or memory architecture")
	}
	if cfg.DeviceName != nil {
		name := *cfg.DeviceName
		if name == "" || name != strings.TrimSpace(name) || utf8.RuneCountInString(name) > 120 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
			return cfg, errors.New("invalid deviceName")
		}
	}
	decoder := jsontext.NewDecoder(bytes.NewReader(data))
	for decoder.PeekKind() != 0 {
		token, err := decoder.ReadToken()
		if err != nil || token.Kind() == 'n' {
			return cfg, errors.New("unexpected null or invalid service configuration")
		}
	}
	ids := map[string]bool{}
	ports := map[int]bool{}
	for i := range cfg.Services {
		s := &cfg.Services[i]
		bad := fmt.Errorf("invalid service at index %d", i)
		if !serviceID.MatchString(s.ID) || ids[s.ID] || strings.TrimSpace(s.Name) == "" || utf8.RuneCountInString(s.Name) > 80 || !s.MemoryBudget.valid(unified) || len(s.Commands) != 3 {
			return cfg, bad
		}
		ids[s.ID] = true
		for _, k := range []string{"start", "stop", "status"} {
			v := s.Commands[k]
			if strings.TrimSpace(v) == "" || strings.ContainsRune(v, 0) || utf8.RuneCountInString(v) > 4096 {
				return cfg, bad
			}
		}
		switch s.Kind {
		case "llm":
			s.IsLLM = true
		case "breeze-tts", "comfyui":
			if s.IsLLM {
				return cfg, bad
			}
		case "":
		default:
			return cfg, bad
		}
		if s.Kind != "comfyui" && (s.RootDir != "" || s.ModelsDir != "" || s.Ops != nil) {
			return cfg, bad
		}
		for _, dir := range []string{s.RootDir, s.ModelsDir} {
			if dir != "" && (!filepath.IsAbs(dir) || filepath.Dir(dir) == dir || filepath.Clean(dir) != dir) {
				return cfg, bad
			}
		}
		if s.Endpoint != "" || s.IsLLM || s.Kind != "" {
			m := localOrigin.FindStringSubmatch(s.Endpoint)
			if m == nil {
				return cfg, bad
			}
			s.port, _ = strconv.Atoi(m[1])
			if s.port > 65535 || ports[s.port] || s.port == 8192 {
				return cfg, bad
			}
			ports[s.port] = true
		}
	}
	return cfg, nil
}
