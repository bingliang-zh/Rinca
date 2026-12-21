//go:build windows

package privatefs

// SyncDir is a no-op on Windows: FlushFileBuffers on a directory handle
// requires write access the plain open does not grant (it fails with access
// denied), and NTFS already journals directory entries on rename.
func SyncDir(string) error { return nil }
