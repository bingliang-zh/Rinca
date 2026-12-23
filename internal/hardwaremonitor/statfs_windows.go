package hardwaremonitor

import "golang.org/x/sys/windows"

func mountCapacity(path string) (float64, float64, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, err
	}
	var total, available uint64
	err = windows.GetDiskFreeSpaceEx(p, &available, &total, nil)
	return float64(total), float64(available), err
}
