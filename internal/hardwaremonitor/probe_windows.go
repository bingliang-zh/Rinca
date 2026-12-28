package hardwaremonitor

import (
	"os/exec"

	"golang.org/x/sys/windows"
)

// A console utility spawned from a GUI process otherwise creates a new terminal
// on every GPU poll, even if its stdout is piped.
func configureProbe(cmd *exec.Cmd) {
	cmd.SysProcAttr = &windows.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
}
