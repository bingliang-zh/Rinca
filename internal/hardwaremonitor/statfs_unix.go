//go:build !windows

package hardwaremonitor

import "syscall"

func mountCapacity(path string) (float64, float64, error) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return 0, 0, err
	}
	total, available := statfsCapacity(&stat)
	return total, available, nil
}
