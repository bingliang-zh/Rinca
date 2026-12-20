// The Go-owned worker pseudo-terminal (spec 61's worker process launch and PTY
// contract).
//
// The gateway owns the Pi worker's terminal: a standard Unix pty on
// macOS/Linux (creack/pty) and ConPTY (charmbracelet/x/conpty plus
// golang.org/x/sys process handles) on Windows. node-pty is gone: the Node
// sidecar inherits the terminal the gateway created and never opens one itself.
//
// TerminateWorker is the normative termination order. ConPTY re-synthesizes
// control sequences, so neither gateway nor browser may byte-match terminal
// output against a raw child stream; recovery rides the protocol's own cursors
// and replay markers.

package fleetgateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// ProcessPTY is the pseudo-terminal surface the gateway uses for one worker.
// Close unblocks a pending Read with an invalid-handle (Windows) or I/O error;
// that error is the normal end-of-stream signal, never a failure.
type ProcessPTY interface {
	io.ReadWriteCloser
	Resize(cols, rows int) error
}

// WorkerProcess is a started Pi worker child plus the terminal it runs on.
// The launcher owns the one Wait, publishing it as Done.
type WorkerProcess interface {
	Pid() int
	// Done closes once the child has exited.
	Done() <-chan struct{}
	// ForceKill is the last-resort step; it is idempotent.
	ForceKill()
	// Pty exposes the Go-owned terminal.
	Pty() ProcessPTY
}

// WorkerLaunch is one sidecar launch: `node <script>` directly — never a
// `.cmd` wrapper and never `cmd.exe /c` — on a fresh PTY.
type WorkerLaunch struct {
	NodePath string
	Script   string
	Cwd      string
	Cols     int
	Rows     int
	// Env carries entries applied over the inherited environment, chiefly
	// HUB_PI_WORKER_OPTIONS.
	Env map[string]string
}

// WorkerLauncher starts one worker child. Production implementations are
// platform-specific (pty_unix.go, pty_windows.go); tests inject fakes so the
// termination order is verifiable without a real child.
type WorkerLauncher interface {
	Start(ctx context.Context, launch WorkerLaunch) (WorkerProcess, error)
}

// IdleExitCadence is the interactive Pi exit sequence: two interrupts in quick
// succession. Stopping an idle interactive Pi starts with this
// application-level control, never a signal.
type IdleExitCadence struct {
	Interrupt []byte
	Repeat    int
	Delay     time.Duration
}

// DefaultIdleExitCadence is Ctrl+C twice.
func DefaultIdleExitCadence() IdleExitCadence {
	return IdleExitCadence{Interrupt: []byte{0x03}, Repeat: 2, Delay: 150 * time.Millisecond}
}

// TerminationStep names one phase of the normative order, so a test can assert
// the exact sequence a worker went through.
type TerminationStep string

const (
	StepControl      TerminationStep = "control"
	StepWait         TerminationStep = "wait"
	StepFlush        TerminationStep = "flush"
	StepClosePTY     TerminationStep = "close-pty"
	StepForceKill    TerminationStep = "force-kill"
	StepWaitAfterPTY TerminationStep = "wait-after-pty"
)

// waitGrace is how long each wait phase allows the child to stop on its own.
const waitGrace = 2 * time.Second

// flushWindow is how long the terminal may drain trailing bytes before it is
// closed.
const flushWindow = 250 * time.Millisecond

// TerminateWorker stops one worker in the normative order of spec 61:
// application-level control (the caller's own control, such as closing the
// worker's RPC socket, then the interrupt / double Ctrl+C idle-exit cadence on
// the terminal), wait with a timeout, a short flush window so the terminal
// drains its trailing bytes, close the PTY, and force-kill only as the last
// resort. A child still running at the end is an error: an orphan worker must
// not outlive its session. `trace` records each phase in order.
func TerminateWorker(process WorkerProcess, control func(), cadence IdleExitCadence, trace func(TerminationStep)) error {
	if process == nil {
		return nil
	}
	note := func(step TerminationStep) {
		if trace != nil {
			trace(step)
		}
	}
	note(StepControl)
	if control != nil {
		control()
	}
	// A worker that honours the application-level control never sees an
	// interrupt, a PTY close, or a signal: the cadence belongs to the control
	// phase and is only spent on a process that is still running.
	if !alreadyDone(process) {
		if pty := process.Pty(); pty != nil {
			for attempt := 0; attempt < cadence.Repeat; attempt++ {
				if attempt > 0 && cadence.Delay > 0 {
					time.Sleep(cadence.Delay)
				}
				_, _ = pty.Write(cadence.Interrupt)
			}
		}
	}
	note(StepWait)
	if waited(process, waitGrace) {
		return nil
	}
	note(StepFlush)
	time.Sleep(flushWindow)
	note(StepClosePTY)
	if pty := process.Pty(); pty != nil {
		_ = pty.Close()
	}
	note(StepWaitAfterPTY)
	if waited(process, waitGrace) {
		return nil
	}
	note(StepForceKill)
	process.ForceKill()
	if waited(process, waitGrace) {
		return nil
	}
	return errors.New("Pi did not stop")
}

func alreadyDone(process WorkerProcess) bool {
	select {
	case <-process.Done():
		return true
	default:
		return false
	}
}

func waited(process WorkerProcess, timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-process.Done():
		return true
	case <-timer.C:
		return false
	}
}

// NodeExecutable resolves the real node executable for the Pi worker sidecar.
// On Windows only `node.exe` qualifies: the `.cmd`/`.ps1` shims npm leaves
// behind cannot be passed to CreateProcess, and the wrapper invites
// path-quoting damage and the `Terminate batch job (Y/N)?` prompt (spec 61).
// goos is a parameter so the rule is testable on every host.
func NodeExecutable(explicit, pathValue, goos string) (string, error) {
	candidates := make([]string, 0, 8)
	if explicit != "" {
		// A pinned wrapper is refused outright: the operator asked for exactly
		// this binary, and silently substituting a different one would hide a
		// broken installation.
		if goos == "windows" {
			switch strings.ToLower(filepath.Ext(explicit)) {
			case ".cmd", ".ps1", ".bat":
				return "", fmt.Errorf("%s cannot be launched directly on Windows; pin node.exe", filepath.Base(explicit))
			}
		}
		candidates = append(candidates, explicit)
	}
	for _, dir := range filepath.SplitList(pathValue) {
		if dir == "" {
			continue
		}
		name := "node"
		if goos == "windows" {
			name += ".exe"
		}
		candidates = append(candidates, filepath.Join(dir, name))
	}
	for _, candidate := range candidates {
		if goos == "windows" {
			switch filepath.Ext(candidate) {
			case ".cmd", ".ps1", ".bat":
				continue
			}
		}
		info, err := os.Stat(candidate)
		if err == nil && !info.IsDir() {
			return candidate, nil
		}
	}
	return "", errors.New("node is required to run the Pi worker sidecar")
}

// environmentPairs flattens the extra environment entries a launch adds over
// the inherited environment.
func environmentPairs(values map[string]string) []string {
	pairs := make([]string, 0, len(values))
	for key, value := range values {
		pairs = append(pairs, key+"="+value)
	}
	return pairs
}

// runtimeGOOS is a seam so the node resolution rule is testable for every
// target from one host.
func runtimeGOOS() string { return runtime.GOOS }
