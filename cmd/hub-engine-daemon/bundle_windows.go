//go:build traybundle

package main

import (
	"bytes"
	_ "embed"
	"os"
	"strings"
)

//go:embed tray.exe
var trayImage []byte

func init() {
	installTray = func() error {
		exe, err := os.Executable()
		if err != nil {
			return err
		}
		// The digest in the filename lets --update restore the previous task.
		// Adding a second Hub must not overwrite the running GUI executable.
		path := strings.TrimSuffix(exe, ".exe") + "-tray.exe"
		if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, trayImage) {
			return nil
		}
		return writePrivate(path, trayImage)
	}
}
