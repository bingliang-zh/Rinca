package fleetgateway

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// writeTestFile drops a small executable stand-in into dir for launch-rule
// tests that only need the file to exist on a PATH search.
func writeTestFile(dir, name string, content []byte) error {
	return os.WriteFile(filepath.Join(dir, name), content, 0o755)
}

// fakePTY records what the termination order wrote to the terminal and can hold
// a reader hostage, which is the only way to prove the PTY is closed before the
// child is force-killed.
type fakePTY struct {
	mu       sync.Mutex
	writes   []string
	closed   bool
	closeErr error
	release  chan struct{}
}

func newFakePTY() *fakePTY {
	return &fakePTY{release: make(chan struct{})}
}

func (p *fakePTY) Read(buffer []byte) (int, error) {
	<-p.release
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return 0, p.readClosedError()
	}
	return 0, nil
}

func (p *fakePTY) readClosedError() error {
	if p.closeErr != nil {
		return p.closeErr
	}
	return errors.New("read from closed pty")
}

func (p *fakePTY) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return 0, errors.New("write to closed pty")
	}
	p.writes = append(p.writes, string(data))
	return len(data), nil
}

func (p *fakePTY) Close() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return errors.New("pty closed twice")
	}
	p.closed = true
	close(p.release)
	return nil
}

func (p *fakePTY) Resize(int, int) error { return nil }

func (p *fakePTY) written() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.writes)
}

func (p *fakePTY) isClosed() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.closed
}

// fakeProcess is a worker child that exits on command, so each phase of the
// termination order can be forced and observed.
type fakeProcess struct {
	pty      *fakePTY
	done     chan struct{}
	exited   atomic.Bool
	killed   atomic.Bool
	killOnce sync.Once
	onKill   func()
}

func newFakeProcess() *fakeProcess {
	process := &fakeProcess{pty: newFakePTY(), done: make(chan struct{})}
	process.onKill = process.exit
	return process
}

func (p *fakeProcess) Pid() int                { return 4242 }
func (p *fakeProcess) Done() <-chan struct{}   { return p.done }
func (p *fakeProcess) Pty() ProcessPTY         { return p.pty }
func (p *fakeProcess) exit()                   { p.exited.Store(true); close(p.done) }
func (p *fakeProcess) ForceKill()              { p.killOnce.Do(p.onKill) }
func (p *fakeProcess) killedChild() bool       { return p.killed.Load() }
func (p *fakeProcess) hasExited() bool         { return p.exited.Load() }

// TestTerminateWorkerOrderForAStubbornChild pins the full normative order of
// spec 61: application control first, then the idle-exit cadence on the
// terminal, a bounded wait, a short flush, close the PTY, and only then
// force-kill. No step may be skipped and none may repeat.
func TestTerminateWorkerOrderForAStubbornChild(t *testing.T) {
	process := newFakeProcess()
	// The child ignores interrupts and the RPC hang-up: every wait must expire.
	process.onKill = func() { process.exit() }
	var steps []TerminationStep
	var controls int
	err := TerminateWorker(process, func() { controls++ }, IdleExitCadence{
		Interrupt: []byte{0x03}, Repeat: 2, Delay: time.Millisecond,
	}, func(step TerminationStep) { steps = append(steps, step) })
	if err != nil {
		t.Fatalf("terminate = %v; force-kill must have reaped the child", err)
	}
	if controls != 1 {
		t.Fatalf("application-level control ran %d times", controls)
	}
	want := []TerminationStep{StepControl, StepWait, StepFlush, StepClosePTY, StepWaitAfterPTY, StepForceKill}
	if !slices.Equal(steps, want) {
		t.Fatalf("termination order = %v, want %v", steps, want)
	}
	if writes := process.pty.written(); len(writes) != 2 || writes[0] != "\x03" {
		t.Fatalf("idle-exit cadence = %q, want two interrupts", writes)
	}
	if !process.pty.isClosed() {
		t.Fatal("the PTY must be closed before the child is force-killed")
	}
	if !process.hasExited() {
		t.Fatal("the child must be gone when TerminateWorker returns: no orphan worker")
	}
}

// TestTerminateWorkerStopsAtTheFirstCooperativeStep proves the order is a
// ladder, not a checklist: a worker that honours the application-level control
// (its RPC socket closing, which is how a live Pi sidecar learns to shut down)
// never sees an interrupt, a PTY close, or a kill signal.
func TestTerminateWorkerStopsAtTheFirstCooperativeStep(t *testing.T) {
	process := newFakeProcess()
	var steps []TerminationStep
	err := TerminateWorker(process, process.exit, IdleExitCadence{
		Interrupt: []byte{0x03}, Repeat: 2, Delay: time.Millisecond,
	}, func(step TerminationStep) { steps = append(steps, step) })
	if err != nil {
		t.Fatalf("terminate = %v", err)
	}
	if !slices.Equal(steps, []TerminationStep{StepControl, StepWait}) {
		t.Fatalf("order = %v, want control then a successful wait", steps)
	}
	if writes := process.pty.written(); len(writes) != 0 {
		t.Fatalf("a cooperative worker must not be interrupted on its terminal: %q", writes)
	}
	if process.pty.isClosed() {
		t.Fatal("a cooperative worker must not have its terminal yanked")
	}
	if process.killedChild() {
		t.Fatal("a cooperative worker must not be force-killed")
	}
}

// TestTerminateWorkerKeepsTerminalOutputUpToTheKill proves the flush window
// runs while the PTY is still open, so the last bytes the child wrote are in
// the replay ring before the terminal disappears.
func TestTerminateWorkerKeepsTerminalOutputUpToTheKill(t *testing.T) {
	process := newFakeProcess()
	// The child answers the interrupt with output after a delay inside the
	// flush window: closing the PTY earlier would lose it.
	go func() {
		for {
			if len(process.pty.written()) > 0 {
				break
			}
			time.Sleep(time.Millisecond)
		}
		_, _ = process.pty.Write([]byte("last words"))
	}()
	err := TerminateWorker(process, func() {
		go func() {
			time.Sleep(2 * time.Second)
			process.exit()
		}()
	}, IdleExitCadence{Interrupt: []byte{0x03}, Repeat: 1}, nil)
	if err != nil {
		t.Fatalf("terminate = %v", err)
	}
	var drained strings.Builder
	for _, write := range process.pty.written() {
		drained.WriteString(write)
	}
	if !strings.Contains(drained.String(), "last words") {
		t.Fatalf("terminal writes before the PTY closed = %q", drained.String())
	}
}

// TestTerminateWorkerReportsAnOrphan proves a child that survives every step is
// reported rather than leaked: the caller must not tell the browser the session
// closed while its worker is still running.
func TestTerminateWorkerReportsAnOrphan(t *testing.T) {
	process := newFakeProcess()
	process.onKill = func() {} // even SIGKILL-equivalent does not reap it
	var steps []TerminationStep
	err := TerminateWorker(process, nil, IdleExitCadence{Interrupt: []byte{0x03}, Repeat: 1},
		func(step TerminationStep) { steps = append(steps, step) })
	if err == nil || !strings.Contains(err.Error(), "Pi did not stop") {
		t.Fatalf("terminate = %v, want an orphan report", err)
	}
	last := steps[len(steps)-1]
	if last != StepForceKill {
		t.Fatalf("order ended at %v, want the force kill last", last)
	}
	if process.hasExited() {
		t.Fatal("the test child must still be running")
	}
}

// TestTerminateWorkerUnblocksAPendingTerminalRead pins the property the PTY pump
// relies on: closing the PTY releases the reader that is blocked on the master,
// so termination cannot hang on that goroutine.
func TestTerminateWorkerUnblocksAPendingTerminalRead(t *testing.T) {
	process := newFakeProcess()
	readErr := make(chan error, 1)
	go func() {
		buffer := make([]byte, 4096)
		_, err := process.Pty().Read(buffer)
		readErr <- err
	}()
	time.Sleep(20 * time.Millisecond)
	select {
	case err := <-readErr:
		t.Fatalf("the fake reader finished before the PTY closed: %v", err)
	default:
	}
	if err := TerminateWorker(process, nil, IdleExitCadence{Interrupt: []byte{0x03}, Repeat: 1}, nil); err != nil {
		t.Fatalf("terminate = %v", err)
	}
	select {
	case err := <-readErr:
		if err == nil {
			t.Fatal("a PTY read released by Close must report the closed handle")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("closing the PTY did not unblock the pending terminal read")
	}
}

// TestNodeExecutableNeverResolvesAWrapper pins the Pi worker launch rule of
// spec 61: on Windows the gateway passes the real node.exe to CreateProcess and
// never a shell wrapper, because `node.cmd` invites cmd.exe quoting damage and
// the `Terminate batch job (Y/N)?` prompt on shutdown.
func TestNodeExecutableNeverResolvesAWrapper(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{"node", "node.exe", "node.cmd", "node.ps1", "node.bat"} {
		if err := writeTestFile(dir, name, []byte("#!/bin/sh\n")); err != nil {
			t.Fatal(err)
		}
	}
	pathValue := dir + string(os.PathListSeparator) + "/nonexistent"
	if got, err := NodeExecutable("", pathValue, "windows"); err != nil || !strings.HasSuffix(got, "node.exe") {
		t.Fatalf("Windows node = %q, %v; want node.exe", got, err)
	}
	if got, err := NodeExecutable("", pathValue, "linux"); err != nil || !strings.HasSuffix(got, "node") {
		t.Fatalf("POSIX node = %q, %v; want node", got, err)
	}
	// An explicit pin is honoured only when it is a real executable: a pinned
	// wrapper is rejected rather than silently followed.
	if _, err := NodeExecutable(filepath.Join(dir, "node.cmd"), pathValue, "windows"); err == nil {
		t.Fatal("a pinned node.cmd must be refused on Windows")
	}
	if got, err := NodeExecutable(filepath.Join(dir, "node.exe"), pathValue, "windows"); err != nil || filepath.Base(got) != "node.exe" {
		t.Fatalf("pinned node.exe = %q, %v", got, err)
	}
	// Nothing on PATH: the launch fails instead of inventing a command.
	if _, err := NodeExecutable("", "/definitely-not-here", "windows"); err == nil {
		t.Fatal("a missing node must fail the launch")
	}
	// A directory named node.exe is not a node executable: the loop has to skip
	// it and keep searching PATH.
	shadow := filepath.Join(dir, "shadow")
	if err := os.MkdirAll(filepath.Join(shadow, "node.exe"), 0o700); err != nil {
		t.Fatal(err)
	}
	found, err := NodeExecutable("", shadow+string(os.PathListSeparator)+dir, "windows")
	if err != nil || found != filepath.Join(dir, "node.exe") {
		t.Fatalf("node resolution skipped directories wrong: %q, %v", found, err)
	}
}
