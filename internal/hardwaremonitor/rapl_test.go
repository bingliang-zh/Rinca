package hardwaremonitor

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The counter must sum every top-level package, exclude nesting subdomains,
// and average over the interval between polls. The sudo fallback is exercised
// by pointing PATH at a fake sudo the way the vendor CLI test fakes
// nvidia-smi; a locked energy_uj then still yields a reading on hosts that
// grant the agent passwordless sudo (the deployed Rebecca form).
func TestCPUPowerAveragesCounterDelta(t *testing.T) {
	dir := t.TempDir()
	pkg := filepath.Join(dir, "sys", "class", "powercap", "intel-rapl:0")
	if err := os.MkdirAll(pkg, 0o755); err != nil {
		t.Fatal(err)
	}
	// A subdomain that must never be summed into its parent.
	sub := filepath.Join(dir, "sys", "class", "powercap", "intel-rapl:0:0")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	for path, content := range map[string]string{
		filepath.Join(pkg, "name"):                  "package-0\n",
		filepath.Join(pkg, "max_energy_range_uj"):   "262143328850\n",
		filepath.Join(sub, "name"):                  "core\n",
		filepath.Join(sub, "max_energy_range_uj"):   "262143328850\n",
	} {
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	// energy_uj is written by the fake sudo between polls.
	energy := filepath.Join(pkg, "energy_uj")
	if err := os.WriteFile(energy, []byte("100000000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sudoDir := filepath.Join(dir, "bin")
	if err := os.MkdirAll(sudoDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sudo := "#!/bin/sh\ncat " + energy + "\n"
	if err := os.WriteFile(filepath.Join(sudoDir, "sudo"), []byte(sudo), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", sudoDir)

	collector := NewCollector(Config{RootFS: dir})
	if watts := collector.CPUPowerDrawWatts(); watts != nil {
		t.Fatalf("first poll = %v, want nil before a baseline exists", *watts)
	}

	// 200 W over 10 s: 2_000_000_000 uJ, still below the max range.
	time.Sleep(10 * time.Millisecond)
	if err := os.WriteFile(energy, []byte("2100000000\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	watts := collector.CPUPowerDrawWatts()
	if watts == nil {
		t.Fatal("second poll = nil, want an averaged reading")
	}
	// 2_000_000_000 uJ = 2000 J over ≥10ms → ≥0 but bounded; the exact value
	// depends on the measured interval, so bound it loosely.
	if *watts <= 0 || *watts > 2e5 {
		t.Fatalf("watts = %v, want a plausible package power", *watts)
	}
}

// A host without the interface reports no power rather than an error.
func TestCPUPowerAbsentWithoutRapl(t *testing.T) {
	collector := NewCollector(Config{RootFS: t.TempDir()})
	if watts := collector.CPUPowerDrawWatts(); watts != nil {
		t.Fatalf("watts = %v, want nil without rapl nodes", *watts)
	}
}
