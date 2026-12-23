package privatefs

import (
	"os"
	"path/filepath"
)

// UserPath resolves a built-in default at runtime without falling back to the
// working directory when a service has no home. Callers can still override it.
func UserPath(relative string) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || !filepath.IsLocal(relative) {
		return ""
	}
	return filepath.Join(home, relative)
}
