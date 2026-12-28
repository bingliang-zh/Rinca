//go:build !windows

package hardwaremonitor

import "os/exec"

func configureProbe(*exec.Cmd) {}
