package hardwaremonitor

import (
	"os"
	"path/filepath"
	"testing"

	monitorv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/monitor/v1"
)

// A GPU host must not be reported as having no accelerator collector. The
// deployed Spark hosts regressed every sample to `partial` because the query
// flag lost its leading dashes and nvidia-smi exited 255.
func TestAcceleratorsQueriesTheVendorCli(t *testing.T) {
	dir := t.TempDir()
	argv := filepath.Join(dir, "argv.txt")
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > " + argv +
		"\nprintf 'GPU-1, NVIDIA GB10, 0, 41, 6.6, [N/A], [N/A], [N/A]\\n'\n"
	if err := os.WriteFile(filepath.Join(dir, "nvidia-smi"), []byte(script), 0o755); err != nil {
		t.Fatalf("write fake cli: %v", err)
	}
	t.Setenv("PATH", dir)

	collector := NewCollector(Config{MemoryArchitecture: monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_UNIFIED})
	devices, errors := collector.Accelerators()
	if len(errors) != 0 {
		t.Fatalf("errors = %v, want none for a working collector", errors)
	}
	if len(devices) != 1 {
		t.Fatalf("devices = %d, want 1", len(devices))
	}

	saved, err := os.ReadFile(argv)
	if err != nil {
		t.Fatalf("read argv: %v", err)
	}
	if got := string(saved); got[:11] != "--query-gpu" {
		t.Errorf("first cli argument = %q, want the long --query-gpu= flag", got)
	}
}
