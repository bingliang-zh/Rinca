//go:build windows

// The Windows worker pseudo-terminal: ConPTY (charmbracelet/x/conpty plus
// golang.org/x/sys process handles) owned by the Go gateway (spec 61). The Pi
// sidecar inherits this terminal; node-pty is gone. ConPTY re-synthesizes
// control sequences, so terminal recovery rides the protocol's cursors and
// replay markers, never byte equality against a raw child stream. Closing the
// ConPTY unblocks a pending read with an invalid-handle error: that is the
// normal end-of-stream signal, not a failure.

package fleetgateway

import (
	"context"
	"errors"
	"os"
	"sync"
	"syscall"

	"github.com/charmbracelet/x/conpty"
	"golang.org/x/sys/windows"
)

// createNewProcessGroup keeps the worker in its own console process group so
// the shutdown sequence reaches it and not this service's console.
const createNewProcessGroup = 0x00000200

// errInvalidHandle is the ClosePseudoConsole signature on a blocked reader.
var errInvalidHandle = syscall.Errno(windows.ERROR_INVALID_HANDLE)

// PtyLauncher starts Pi worker sidecars on a ConPTY.
type PtyLauncher struct{}

func (PtyLauncher) Start(ctx context.Context, launch WorkerLaunch) (WorkerProcess, error) {
	node := launch.NodePath
	if node == "" {
		resolved, err := NodeExecutable("", os.Getenv("PATH"), "windows")
		if err != nil {
			return nil, err
		}
		node = resolved
	}
	terminal, err := conpty.New(launch.Cols, launch.Rows, 0)
	if err != nil {
		return nil, err
	}
	env := append(os.Environ(), environmentPairs(launch.Env)...)
	// Spawn composes the entire Windows command line from args. Without
	// argv[0], Node consumes the script name as its own and opens a REPL.
	pid, handle, err := terminal.Spawn(node, []string{node, launch.Script}, &syscall.ProcAttr{
		Dir:   launch.Cwd,
		Env:   env,
		Files: []uintptr{terminal.InPipeReadFd(), terminal.OutPipeWriteFd(), terminal.OutPipeWriteFd()},
		Sys:   &syscall.SysProcAttr{CreationFlags: createNewProcessGroup},
	})
	if err != nil {
		_ = terminal.Close()
		return nil, err
	}
	process := &startedProcess{
		pid:    pid,
		handle: windows.Handle(handle),
		pty:    &conPTY{terminal: terminal},
		done:   make(chan struct{}),
	}
	go func() {
		// The one wait for this child: the process handle signals when the
		// worker exits, on its own or after the PTY closed underneath it.
		_, _ = windows.WaitForSingleObject(process.handle, windows.INFINITE)
		close(process.done)
	}()
	// ctx bounds startup only; termination is the caller's, in the
	// normative order of spec 61, so an orphan cannot survive it.
	_ = ctx
	return process, nil
}

// conPTY adapts the ConPTY handle pair to ProcessPTY.
type conPTY struct {
	terminal *conpty.ConPty
}

func (p *conPTY) Read(buffer []byte) (int, error) {
	read, err := p.terminal.Read(buffer)
	if errors.Is(err, errInvalidHandle) {
		// The PTY was closed while this read was pending: end of stream.
		return read, nil
	}
	return read, err
}

func (p *conPTY) Write(data []byte) (int, error) { return p.terminal.Write(data) }
func (p *conPTY) Close() error                   { return p.terminal.Close() }
func (p *conPTY) Resize(cols, rows int) error    { return p.terminal.Resize(cols, rows) }

// startedProcess is the ConPTY child: a process handle plus its terminal.
type startedProcess struct {
	pid      int
	handle   windows.Handle
	pty      ProcessPTY
	done     chan struct{}
	killOnce sync.Once
}

func (p *startedProcess) Pid() int              { return p.pid }
func (p *startedProcess) Done() <-chan struct{} { return p.done }
func (p *startedProcess) Pty() ProcessPTY       { return p.pty }
func (p *startedProcess) ForceKill() {
	p.killOnce.Do(func() {
		_ = windows.TerminateProcess(p.handle, 1)
	})
}
