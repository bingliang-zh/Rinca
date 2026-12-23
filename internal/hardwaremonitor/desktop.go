package hardwaremonitor

import (
	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/host"
	"github.com/shirou/gopsutil/v4/mem"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
)

func (c *Collector) desktop() bool {
	return c.cfg.RootFS == "" && (runtime.GOOS == "darwin" || runtime.GOOS == "windows")
}
func desktopHost() (Host, error) {
	boot, err := host.BootTime()
	if err != nil {
		return Host{}, err
	}
	uptime, err := host.Uptime()
	return Host{BootID: strconv.FormatUint(boot, 10), UptimeSeconds: finite(float64(uptime))}, err
}
func desktopCPU() (CPU, []Error) {
	m := CPU{LogicalCores: uint32(runtime.NumCPU())}
	usage, err := cpu.Percent(0, false)
	if err != nil || len(usage) == 0 {
		return m, []Error{{Component: "cpu", Code: "read_failed"}}
	}
	m.UtilizationPercent = finite(usage[0])
	return m, nil
}
func (c *Collector) desktopMemory() (Memory, error) {
	v, err := mem.VirtualMemory()
	if err != nil {
		return Memory{}, err
	}
	return Memory{Architecture: c.cfg.MemoryArchitecture, TotalBytes: finite(float64(v.Total)), UsedBytes: finite(float64(v.Total - v.Available))}, nil
}
func desktopFilesystems() ([]Filesystem, []Error) {
	home, err := os.UserHomeDir()
	mount := filepath.VolumeName(home) + string(os.PathSeparator)
	if runtime.GOOS == "darwin" {
		mount = "/System/Volumes/Data"
		if _, e := os.Stat(mount); e != nil {
			mount = "/"
		}
	}
	usage, e := StatfsUsage(mount)
	if err != nil || e != nil {
		return nil, []Error{{Component: "filesystems", Code: "read_failed"}}
	}
	return []Filesystem{{ID: "home", Label: "Home", MountPoint: mount, UsedBytes: usage.Used, TotalBytes: usage.Total}}, nil
}
