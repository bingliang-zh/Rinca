package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// Memory accounting is independent of service identity. Unknown accelerators
// must not be assumed to share RAM merely because the CPU is ARM64.
func memoryArchitecture() string {
	if value := strings.TrimSpace(os.Getenv("HARDWARE_MEMORY_ARCHITECTURE")); value != "" {
		return strings.ToLower(value)
	}
	if runtime.GOOS == "darwin" && runtime.GOARCH == "arm64" {
		return "unified"
	}
	if runtime.GOOS == "linux" && unifiedLinuxMemory(env("HARDWARE_AGENT_ROOTFS", "/")) {
		return "unified"
	}
	return "host-only"
}

func unifiedLinuxMemory(root string) bool {
	paths, _ := filepath.Glob(filepath.Join(root, "proc/driver/nvidia/gpus/*/information"))
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(data), "\n") {
			if strings.HasPrefix(line, "Model:") && strings.Contains(line, "GB10") {
				return true
			}
		}
	}
	return false
}
