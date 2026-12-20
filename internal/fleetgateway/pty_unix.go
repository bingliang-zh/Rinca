//go:build !windows

// The Unix worker pseudo-terminal: a standard pty owned by the Go gateway
// (spec 61). The Pi sidecar inherits this terminal; node-pty is gone.

package fleetgateway

import (
	"context"
	"os"
	"os/exec"
	"sync"

	"github.com/creack/pty"
)

// PtyLauncher starts Pi worker sidecars on a Unix pty.
type PtyLauncher struct{}

func (PtyLauncher) Start(ctx context.Context, launch WorkerLaunch) (WorkerProcess, error) {
	node := launch.NodePath
	if node == "" {
		resolved, err := NodeExecutable("", os.Getenv("PATH"), runtimeGOOS())
		if err != nil {
			return nil, err
		}
		node = resolved
	}
	command := exec.Command(node, launch.Script)
	if launch.Cwd != "" {
		command.Dir = launch.Cwd
	}
	command.Env = append(os.Environ(), environmentPairs(launch.Env)...)
	master, err := pty.StartWithSize(command, &pty.Winsize{Cols: uint16(launch.Cols), Rows: uint16(launch.Rows)})
	if err != nil {
		return nil, err
	}
	process := &startedProcess{
		command: command,
		pty:     &filePTY{file: master},
		done:    make(chan struct{}),
	}
	go func() {
		// The one Wait for this child: closing Done publishes the exit to
		// every waiter, including the startup handshake.
		_ = command.Wait()
		close(process.done)
	}()
	// Cancelling the launch context must not orphan the worker: the caller
	// owns termination through TerminateWorker, so ctx only bounds startup.
	_ = ctx
	return process, nil
}

// filePTY is the master side of the child's pty. Closing it unblocks a pending
// read with an I/O error, which the PTY pump treats as the normal end of
// stream.
type filePTY struct {
	file *os.File
}

func (p *filePTY) Read(buffer []byte) (int, error) { return p.file.Read(buffer) }
func (p *filePTY) Write(data []byte) (int, error)  { return p.file.Write(data) }
func (p *filePTY) Close() error                    { return p.file.Close() }
func (p *filePTY) Resize(cols, rows int) error {
	return pty.Setsize(p.file, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// startedProcess is the platform-independent child bookkeeping shared by the
// Unix pty and the Windows ConPTY launcher.
type startedProcess struct {
	command   *exec.Cmd
	pty       ProcessPTY
	done      chan struct{}
	killOnce  sync.Once
}

func (p *startedProcess) Pid() int {
	if p.command.Process == nil {
		return 0
	}
	return p.command.Process.Pid
}
func (p *startedProcess) Done() <-chan struct{} { return p.done }
func (p *startedProcess) Pty() ProcessPTY       { return p.pty }
func (p *startedProcess) ForceKill() {
	p.killOnce.Do(func() {
		if p.command.Process != nil {
			_ = p.command.Process.Kill()
		}
	})
}
