//go:build traybundle

package main

import (
	_ "embed"
	"os"
	"path/filepath"
)

//go:embed tray.exe
var trayImage []byte

func init() {
	entrypoint = func(args []string) error {
		if len(args) != 1 || args[0] != "install-tray" {
			return run(args)
		}
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		return writePrivateFile(filepath.Join(filepath.Dir(exe), trayName), trayImage, 0o755)
	}
}
