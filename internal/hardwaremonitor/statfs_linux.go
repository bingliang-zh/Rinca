//go:build linux

package hardwaremonitor

import "syscall"

// statfsCapacity converts kernel block counters into bytes. The fractional
// block size is the authoritative one because the free-block count uses it.
func statfsCapacity(stat *syscall.Statfs_t) (total float64, available float64) {
	block := uint64(stat.Bsize)
	if stat.Frsize > 0 {
		block = uint64(stat.Frsize)
	}
	return float64(stat.Blocks * block), float64(stat.Bavail * block)
}
