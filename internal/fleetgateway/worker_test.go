package fleetgateway

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"
)

// The scripted Pi sidecar: a test stand-in for the unchanged
// `pi-native-worker.mjs` process. It speaks the worker's JSON-lines protocol
// byte-for-byte — a token hello as its first write, `{ready:true}`, then one
// `{id, result|error}` reply per request — over a real TCP connection to the
// port the gateway published in HUB_PI_WORKER_OPTIONS, and it runs on a fake
// Go-owned PTY so the launch and termination boundaries stay observable.

type scriptedSidecar struct {
	t       *testing.T
	process *scriptedProcess

	mu       sync.Mutex
	rpc      []map[string]any
	conn     net.Conn
	closed   chan struct{}
	closeOne sync.Once
}

func newScriptedSidecar(t *testing.T) *scriptedSidecar {
	t.Helper()
	return &scriptedSidecar{
		t:      t,
		closed: make(chan struct{}),
	}
}

// Start is the WorkerLauncher seam: instead of spawning node, it connects to
// the gateway's listener exactly as the sidecar does.
func (s *scriptedSidecar) Start(_ context.Context, launch WorkerLaunch) (WorkerProcess, error) {
	encoded, ok := launch.Env["HUB_PI_WORKER_OPTIONS"]
	if !ok {
		return nil, errors.New("the gateway launched the sidecar without its options")
	}
	raw, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return nil, fmt.Errorf("HUB_PI_WORKER_OPTIONS is not base64url JSON: %w", err)
	}
	var options WorkerOptions
	if err := json.Unmarshal(raw, &options); err != nil {
		return nil, err
	}
	if options.Port == 0 || options.Token == "" || options.Cwd == "" {
		return nil, fmt.Errorf("the sidecar options are incomplete: %+v", options)
	}
	if launch.Cols <= 0 || launch.Rows <= 0 {
		return nil, fmt.Errorf("the gateway opened a %dx%d terminal", launch.Cols, launch.Rows)
	}
	process := newScriptedProcess(launch.Cols, launch.Rows)
	s.process = process
	address := fmt.Sprintf("127.0.0.1:%d", options.Port)
	var conn net.Conn
	deadline := time.Now().Add(10 * time.Second)
	for {
		conn, err = net.DialTimeout("tcp", address, time.Second)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("the gateway's sidecar listener never answered: %w", err)
		}
		select {
		case <-s.closed:
			return nil, errors.New("the sidecar was closed")
		case <-time.After(10 * time.Millisecond):
		}
	}
	s.mu.Lock()
	s.conn = conn
	s.mu.Unlock()
	hello, _ := json.Marshal(map[string]any{"token": options.Token})
	if _, err := conn.Write(append(hello, '\n')); err != nil {
		return nil, err
	}
	if _, err := conn.Write(append([]byte(`{"ready":true}`), '\n')); err != nil {
		return nil, err
	}
	go s.serve(conn)
	return process, nil
}

// serve answers the gateway's RPC lines until the connection closes, which is
// the application-level control the termination order relies on.
func (s *scriptedSidecar) serve(conn net.Conn) {
	defer conn.Close()
	reader := bufio.NewReader(conn)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			return
		}
		var request struct {
			ID      string `json:"id"`
			Op      string `json:"op"`
			Message string `json:"message"`
		}
		if json.Unmarshal(line, &request) != nil || request.ID == "" {
			continue
		}
		s.mu.Lock()
		s.rpc = append(s.rpc, map[string]any{"op": request.Op, "message": request.Message})
		s.mu.Unlock()
		var result any = map[string]any{}
		switch request.Op {
		case "prompt":
			result = "accepted"
		case "state":
			result = map[string]any{"sessionId": "sidecar-session", "isStreaming": false}
		}
		reply, err := json.Marshal(map[string]any{"id": request.ID, "result": result})
		if err != nil {
			return
		}
		if _, err := conn.Write(append(reply, '\n')); err != nil {
			return
		}
	}
}

// emitPTY drops output into the child's terminal, which the gateway's PTY pump
// must publish into the replay ring.
func (s *scriptedSidecar) emitPTY(data string) { s.process.pty.emit(data) }

func (s *scriptedSidecar) rpcCalls() []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]map[string]any{}, s.rpc...)
}

func (s *scriptedSidecar) close() {
	s.closeOne.Do(func() {
		close(s.closed)
		s.mu.Lock()
		conn := s.conn
		s.mu.Unlock()
		if conn != nil {
			conn.Close()
		}
		s.process.pty.Close()
		s.process.ForceKill()
	})
}

// scriptedProcess is a started child on a fake Go-owned terminal.
type scriptedProcess struct {
	pty  *scriptPTY
	done chan struct{}
	once sync.Once
}

func newScriptedProcess(cols, rows int) *scriptedProcess {
	return &scriptedProcess{pty: newScriptPTY(cols, rows), done: make(chan struct{})}
}

func (p *scriptedProcess) Pid() int              { return 4242 }
func (p *scriptedProcess) Done() <-chan struct{} { return p.done }
func (p *scriptedProcess) Pty() ProcessPTY       { return p.pty }
func (p *scriptedProcess) ForceKill()            { p.once.Do(func() { close(p.done); p.pty.Close() }) }

// scriptPTY is a terminal whose output a test injects and whose input it reads
// back. Closing it unblocks the pending reader with an error — the normal
// end-of-stream signal the pump treats as EOF.
type scriptPTY struct {
	mu      sync.Mutex
	cond    *sync.Cond
	pending []byte
	writes  []string
	dims    [2]int
	closed  bool
}

func newScriptPTY(cols, rows int) *scriptPTY {
	pty := &scriptPTY{dims: [2]int{cols, rows}}
	pty.cond = sync.NewCond(&pty.mu)
	return pty
}

func (p *scriptPTY) emit(data string) {
	p.mu.Lock()
	p.pending = append(p.pending, data...)
	p.mu.Unlock()
	p.cond.Broadcast()
}

func (p *scriptPTY) Read(buffer []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for len(p.pending) == 0 && !p.closed {
		p.cond.Wait()
	}
	if len(p.pending) > 0 {
		n := copy(buffer, p.pending)
		p.pending = p.pending[n:]
		return n, nil
	}
	return 0, io.EOF
}

func (p *scriptPTY) Write(data []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return 0, errors.New("write to closed pty")
	}
	p.writes = append(p.writes, string(data))
	return len(data), nil
}

func (p *scriptPTY) Resize(cols, rows int) error {
	p.mu.Lock()
	p.dims = [2]int{cols, rows}
	p.mu.Unlock()
	return nil
}

func (p *scriptPTY) Close() error {
	p.mu.Lock()
	p.closed = true
	p.mu.Unlock()
	p.cond.Broadcast()
	return nil
}

func (p *scriptPTY) written() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string{}, p.writes...)
}

func (p *scriptPTY) size() [2]int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.dims
}
