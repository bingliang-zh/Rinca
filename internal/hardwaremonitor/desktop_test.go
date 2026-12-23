//go:build darwin || windows

package hardwaremonitor

import "testing"

func TestNativeDesktopSnapshot(t *testing.T) {
	s := NewCollector(Config{}).Snapshot()
	if s.Host.UptimeSeconds == nil || s.CPU.LogicalCores == 0 || s.Memory.TotalBytes == nil || *s.Memory.TotalBytes <= 0 || len(s.Filesystems) == 0 {
		t.Fatalf("missing desktop metrics: %+v", s)
	}
}
