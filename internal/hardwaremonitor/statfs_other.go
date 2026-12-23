//go:build !linux && !windows

package hardwaremonitor

import "syscall"

// statfsCapacity converts kernel block counters into bytes for platforms where
// the kernel exposes only the fundamental block size. Development machines use
// this path; production agents run on Linux.
func statfsCapacity(stat *syscall.Statfs_t) (total float64, available float64) {
	block := uint64(stat.Bsize)
	return float64(stat.Blocks * block), float64(stat.Bavail * block)
}
