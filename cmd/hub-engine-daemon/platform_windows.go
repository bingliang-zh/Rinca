package main

import (
	"context"
	"github.com/bingliang-zh/Rinca/internal/privatefs"
	"golang.org/x/sys/windows"
	"os"
	"os/exec"
)

const errNodeLocked = windows.ERROR_LOCK_VIOLATION

func lockNode(path string) (*os.File, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(p, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_ALWAYS, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	if err := windows.LockFileEx(h, windows.LOCKFILE_EXCLUSIVE_LOCK|windows.LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &windows.Overlapped{}); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}
func canEditStrata(string) bool                            { return false }
func trustedServiceConfig(path string, _ os.FileInfo) bool { return privatefs.PrivatePath(path) }
func serviceCommand(ctx context.Context, command string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "cmd.exe")
	cmd.SysProcAttr = &windows.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW, CmdLine: `cmd.exe /d /s /c "` + command + `"`}
	return cmd
}
