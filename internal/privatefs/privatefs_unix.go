//go:build !windows

package privatefs

import "os"

// PrivatePath reports whether path is private to the current user: a
// directory must be mode 0700 and a file 0600, the modes the installers and
// the gateway create them with.
func PrivatePath(path string) bool {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return false
	}
	if info.IsDir() {
		return info.Mode().Perm() == 0o700
	}
	return info.Mode().IsRegular() && info.Mode().Perm() == 0o600
}

// SyncDir flushes a directory entry so a rename into it survives a crash.
func SyncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
