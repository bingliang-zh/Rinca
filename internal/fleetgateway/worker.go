// The Go-owned Pi worker sidecar client.
//
// The worker is the unchanged Node program `pi-native-worker.mjs`. The gateway
// listens on an ephemeral 127.0.0.1 TCP port, launches
// `node <app dir>/pi-native-worker.mjs` on the Go-owned PTY with
// HUB_PI_WORKER_OPTIONS carrying the connection options as base64url JSON, and
// speaks the worker's JSON-lines RPC exactly as the retired Node client did:
// methods state, messages, image, commands, models, setModel, ui_enable,
// ui_native, abort, ui_response and prompt; a token hello before any traffic;
// a 15 s call timeout and a 30 s startup timeout; a leading-slash command
// written to the PTY as a native input line instead of an RPC.
//
// Process termination follows the normative order of spec 61 and lives in
// TerminateWorker (pty.go).

package fleetgateway

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"
)

const (
	workerCallTimeout    = 15 * time.Second
	workerStartupTimeout = 30 * time.Second
	workerCols           = 100
	workerRows           = 30
	workerTokenBytes     = 32
)

// ErrWorkerExited marks calls and reads whose worker process is gone.
var ErrWorkerExited = errors.New("Pi exited")

// WorkerOptions is the JSON the sidecar reads from HUB_PI_WORKER_OPTIONS
// (base64url-encoded), byte-compatible with the unchanged worker.
type WorkerOptions struct {
	Cwd         string `json:"cwd"`
	SessionFile string `json:"sessionFile,omitempty"`
	Port        int    `json:"port"`
	Token       string `json:"token"`
}

// WorkerState is the worker `state` result.
type WorkerState struct {
	SessionID      string `json:"sessionId,omitempty"`
	SessionFile    string `json:"sessionFile,omitempty"`
	SessionName    string `json:"sessionName,omitempty"`
	SessionVersion *int   `json:"sessionVersion,omitempty"`
	IsStreaming    bool   `json:"isStreaming"`
	ThinkingLevel  string `json:"thinkingLevel,omitempty"`
	Steering       []any  `json:"steering,omitempty"`
	FollowUp       []any  `json:"followUp,omitempty"`
	Model          *struct {
		Provider string `json:"provider"`
		ID       string `json:"id"`
	} `json:"model,omitempty"`
	UI json.RawMessage `json:"ui,omitempty"`
}

// ImageChunk is one `image` result.
type ImageChunk struct {
	MimeType string `json:"mimeType"`
	Bytes    int    `json:"bytes"`
	Data     string `json:"data"`
}

// WorkerEvent is a worker-pushed device event (`reply.completed`,
// `session_changed`, `ui_changed`, `extension_error`, `extension_ui_request`).
type WorkerEvent struct {
	Type         string          `json:"type"`
	Session      string          `json:"session,omitempty"`
	CompletionID string          `json:"completionId,omitempty"`
	UI           json.RawMessage `json:"ui,omitempty"`
	Method       string          `json:"method,omitempty"`
	Message      string          `json:"message,omitempty"`
	Error        string          `json:"error,omitempty"`
}

// Worker is one managed Pi worker process, its Go-owned PTY, and the terminal
// replay ring that PTY feeds.
type Worker struct {
	appDir   string
	cwd      string
	session  string
	nodePath string
	launcher WorkerLauncher
	ring     *TerminalRing
	idleExit IdleExitCadence

	listener net.Listener

	mu        sync.Mutex
	process   WorkerProcess
	conn      net.Conn
	writer    *bufio.Writer
	ready     chan error
	builtins  []BuiltinCommand
	events    []func(WorkerEvent)
	terminal  []func()
	pending   map[string]chan workerReply
	nextID    int
	exitOnce  sync.Once
	exitCh    chan struct{}
	closeOnce sync.Once
}

type workerReply struct {
	result json.RawMessage
	err    string
}

// WorkerConfig names one worker: the directory holding the unchanged sidecar
// files, the working directory, an optional existing session file, and an
// optional pinned node executable (empty resolves from the service PATH).
type WorkerConfig struct {
	AppDir      string
	Cwd         string
	SessionFile string
	NodePath    string
}

// NewWorker prepares one worker. appDir is the directory holding the
// unchanged sidecar program files — the gateway installation's `app` directory,
// which the published release layout keeps for exactly those files.
func NewWorker(config WorkerConfig, launcher WorkerLauncher) *Worker {
	return &Worker{
		appDir:   config.AppDir,
		cwd:      config.Cwd,
		session:  config.SessionFile,
		nodePath: config.NodePath,
		launcher: launcher,
		ring:     NewTerminalRing(),
		pending:  map[string]chan workerReply{},
		exitCh:   make(chan struct{}),
		idleExit: DefaultIdleExitCadence(),
	}
}

// Terminal exposes the replay ring the PTY pump feeds.
func (w *Worker) Terminal() *TerminalRing { return w.ring }

// TerminalStream is this worker's terminal stream key.
func (w *Worker) TerminalStream() string { return w.ring.StreamKey() }

// Exited reports whether the worker process is gone.
func (w *Worker) Exited() bool {
	select {
	case <-w.exitCh:
		return true
	default:
		return false
	}
}

// OnEvent registers a worker-event listener.
func (w *Worker) OnEvent(listener func(WorkerEvent)) {
	w.mu.Lock()
	w.events = append(w.events, listener)
	w.mu.Unlock()
}

// OnTerminal registers a listener woken on PTY output and on exit; the
// returned function detaches it.
func (w *Worker) OnTerminal(listener func()) func() {
	w.mu.Lock()
	w.terminal = append(w.terminal, listener)
	index := len(w.terminal) - 1
	w.mu.Unlock()
	return func() {
		w.mu.Lock()
		if index < len(w.terminal) {
			w.terminal[index] = nil
		}
		w.mu.Unlock()
	}
}

func (w *Worker) notifyTerminal() {
	w.mu.Lock()
	listeners := append([]func(){}, w.terminal...)
	w.mu.Unlock()
	for _, listener := range listeners {
		if listener != nil {
			listener()
		}
	}
}

// Start launches the sidecar and waits for its `ready` line within the startup
// timeout.
func (w *Worker) Start(ctx context.Context) error {
	if w.launcher == nil {
		return errors.New("no Pi worker launcher")
	}
	script := filepath.Join(w.appDir, "pi-native-worker.mjs")
	if _, err := os.Stat(script); err != nil {
		return fmt.Errorf("the Pi worker sidecar program is missing: %w", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	w.listener = listener
	token, err := randomToken(workerTokenBytes)
	if err != nil {
		listener.Close()
		return err
	}
	options := WorkerOptions{
		Cwd: w.cwd, SessionFile: w.session,
		Port: listener.Addr().(*net.TCPAddr).Port, Token: token,
	}
	encoded, err := json.Marshal(options)
	if err != nil {
		listener.Close()
		return err
	}
	process, err := w.launcher.Start(ctx, WorkerLaunch{
		NodePath: w.nodePath,
		Script:   script,
		Cwd:      w.cwd,
		Cols:     workerCols,
		Rows:     workerRows,
		Env:      map[string]string{"HUB_PI_WORKER_OPTIONS": base64.RawURLEncoding.EncodeToString(encoded)},
	})
	if err != nil {
		listener.Close()
		return err
	}
	w.mu.Lock()
	w.process = process
	w.ready = make(chan error, 1)
	w.mu.Unlock()
	go w.pumpPTY(process)
	go func() {
		<-process.Done()
		w.noteExit()
	}()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		accepted <- conn
	}()
	timer := time.NewTimer(workerStartupTimeout)
	defer timer.Stop()
	var conn net.Conn
	select {
	case conn = <-accepted:
	case err := <-w.readyChannel():
		w.abandon(process, listener)
		if err == nil {
			err = errors.New("Pi worker connection failed")
		}
		return err
	case <-ctx.Done():
		w.abandon(process, listener)
		return ctx.Err()
	case <-timer.C:
		w.abandon(process, listener)
		return errors.New("Pi startup timed out")
	}
	helloReader := bufio.NewReader(conn)
	if err := exchangeHello(helloReader, token); err != nil {
		conn.Close()
		w.abandon(process, listener)
		return err
	}
	w.mu.Lock()
	w.conn = conn
	w.writer = bufio.NewWriter(conn)
	w.mu.Unlock()
	go w.readLoop(helloReader)
	select {
	case err := <-w.readyChannel():
		if err != nil {
			conn.Close()
			w.abandon(process, listener)
			return err
		}
		return nil
	case <-timer.C:
		conn.Close()
		w.abandon(process, listener)
		return errors.New("Pi startup timed out")
	}
}

func (w *Worker) abandon(process WorkerProcess, listener net.Listener) {
	listener.Close()
	process.ForceKill()
}

// readyChannel is the startup handshake channel: nil reply means ready, an
// error means the worker died before it reported ready.
func (w *Worker) readyChannel() chan error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.ready == nil {
		w.ready = make(chan error, 1)
	}
	return w.ready
}

// exchangeHello validates the worker's token hello. The caller hands over the
// buffered reader and keeps using it: the sidecar may already have written its
// `ready` line into the same TCP segment, and a fresh reader would lose it.
func exchangeHello(reader *bufio.Reader, token string) error {
	line, err := reader.ReadBytes('\n')
	if err != nil {
		return err
	}
	var hello struct {
		Token string `json:"token"`
	}
	if json.Unmarshal(line, &hello) != nil {
		return errors.New("Pi worker hello is malformed")
	}
	if subtle.ConstantTimeCompare([]byte(hello.Token), []byte(token)) != 1 {
		return errors.New("Pi worker token rejected")
	}
	return nil
}

// pumpPTY copies the Go-owned PTY into the replay ring until the terminal
// closes. A read error after the PTY was closed (invalid handle on Windows,
// I/O error on Unix) is the normal end-of-stream signal, never a failure.
func (w *Worker) pumpPTY(process WorkerProcess) {
	buffer := make([]byte, 32*1024)
	for {
		read, err := process.Pty().Read(buffer)
		if read > 0 {
			w.ring.Append(string(buffer[:read]))
			w.notifyTerminal()
		}
		if err != nil {
			return
		}
	}
}

func (w *Worker) noteExit() {
	w.exitOnce.Do(func() {
		w.ring.MarkExited()
		w.mu.Lock()
		conn := w.conn
		w.conn = nil
		ready := w.ready
		w.ready = nil
		pending := w.pending
		w.pending = map[string]chan workerReply{}
		w.mu.Unlock()
		close(w.exitCh)
		if ready != nil {
			select {
			case ready <- ErrWorkerExited:
			default:
			}
		}
		for _, call := range pending {
			select {
			case call <- workerReply{err: "Pi exited"}:
			default:
			}
		}
		if conn != nil {
			conn.Close()
		}
		w.closeListener()
		w.notifyTerminal()
	})
}

func (w *Worker) closeListener() {
	w.closeOnce.Do(func() {
		if w.listener != nil {
			w.listener.Close()
		}
	})
}

// readLoop parses worker messages: `{ready:true}`, `{event:{...}}` and
// `{id, result|error}` replies.
func (w *Worker) readLoop(reader *bufio.Reader) {
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			w.noteExit()
			return
		}
		var message struct {
			ID       string          `json:"id"`
			Ready    bool            `json:"ready"`
			Builtins json.RawMessage `json:"builtinCommands"`
			Result   json.RawMessage `json:"result"`
			Error    string          `json:"error"`
			Event    json.RawMessage `json:"event"`
		}
		if json.Unmarshal(line, &message) != nil {
			continue
		}
		switch {
		case message.Ready:
			// Optional Pi metadata must never invalidate the ready handshake.
			var builtins []BuiltinCommand
			if json.Unmarshal(message.Builtins, &builtins) != nil {
				builtins = nil
			}
			w.mu.Lock()
			w.builtins = builtins
			ready := w.ready
			w.ready = nil
			w.mu.Unlock()
			if ready != nil {
				select {
				case ready <- nil:
				default:
				}
			}
		case len(message.Event) > 0:
			var event WorkerEvent
			if json.Unmarshal(message.Event, &event) == nil && event.Type != "" {
				w.mu.Lock()
				listeners := append([]func(WorkerEvent){}, w.events...)
				w.mu.Unlock()
				for _, listener := range listeners {
					listener(event)
				}
			}
		case message.ID != "":
			w.mu.Lock()
			call := w.pending[message.ID]
			delete(w.pending, message.ID)
			w.mu.Unlock()
			if call != nil {
				call <- workerReply{result: message.Result, err: message.Error}
			}
		}
	}
}

// call sends one RPC and waits for the reply or the call timeout.
func (w *Worker) call(op string, params map[string]any) (json.RawMessage, error) {
	w.mu.Lock()
	if w.conn == nil || w.writer == nil {
		w.mu.Unlock()
		return nil, errors.New("Pi unavailable")
	}
	w.nextID++
	id := fmt.Sprintf("%d", w.nextID)
	response := make(chan workerReply, 1)
	w.pending[id] = response
	request := map[string]any{"id": id, "op": op}
	for key, value := range params {
		request[key] = value
	}
	payload, err := json.Marshal(request)
	if err == nil {
		payload = append(payload, '\n')
		if _, err = w.writer.Write(payload); err == nil {
			err = w.writer.Flush()
		}
	}
	if err != nil {
		delete(w.pending, id)
		w.mu.Unlock()
		return nil, err
	}
	w.mu.Unlock()
	timer := time.NewTimer(workerCallTimeout)
	defer timer.Stop()
	select {
	case reply := <-response:
		if reply.err != "" {
			return nil, errors.New(reply.err)
		}
		return reply.result, nil
	case <-w.exitCh:
		return nil, ErrWorkerExited
	case <-timer.C:
		w.mu.Lock()
		delete(w.pending, id)
		w.mu.Unlock()
		return nil, errors.New("Pi timed out")
	}
}

func callInto[T any](w *Worker, op string, params map[string]any) (*T, error) {
	raw, err := w.call(op, params)
	if err != nil || len(raw) == 0 || string(raw) == "null" {
		return nil, err
	}
	var value T
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, err
	}
	return &value, nil
}

// TerminalRead returns one replay page of the Go-owned PTY stream.
func (w *Worker) TerminalRead(cursor int) TerminalPage { return w.ring.Read(cursor) }

// TerminalWaitRead returns a replay page, waiting for output while the child
// still runs.
func (w *Worker) TerminalWaitRead(cursor, waitMs int) TerminalPage {
	return w.ring.WaitRead(cursor, waitMs)
}

// TerminalFlushed registers a listener woken on PTY output and on exit; the
// returned function detaches it.
func (w *Worker) TerminalFlushed(listener func()) func() { return w.OnTerminal(listener) }

// State requests the worker's Pi state.
func (w *Worker) State() (*WorkerState, error) { return callInto[WorkerState](w, "state", nil) }

// Messages requests one bounded window from the bundled Pi worker.
func (w *Worker) Messages(before *int) (*transcriptWindow, error) {
	params := map[string]any{"maxBytes": 768 * 1024}
	if before != nil {
		params["before"] = *before
	}
	window, err := callInto[transcriptWindow](w, "messages", params)
	if err != nil && err.Error() == "Invalid cursor" {
		return nil, ErrInvalidCursor
	}
	return window, err
}

// BuiltinCommands returns the installed Pi catalog from startup. A missing
// catalog (nil) is distinct from a supported but empty one.
func (w *Worker) BuiltinCommands() []BuiltinCommand {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.builtins
}

// Commands requests the discoverable skill/prompt/extension catalog.
func (w *Worker) Commands() ([]map[string]any, error) {
	commands, err := callInto[[]map[string]any](w, "commands", nil)
	if commands == nil {
		return nil, err
	}
	return *commands, err
}

// Models requests the selectable model catalog.
func (w *Worker) Models() ([]map[string]string, error) {
	models, err := callInto[[]map[string]string](w, "models", nil)
	if models == nil {
		return nil, err
	}
	return *models, err
}

// SetModel selects one model.
func (w *Worker) SetModel(provider, model string) error {
	_, err := w.call("setModel", map[string]any{"provider": provider, "model": model})
	return err
}

// Image fetches one bounded image chunk from this worker's session.
func (w *Worker) Image(session, image string, offset int) (*ImageChunk, error) {
	return callInto[ImageChunk](w, "image", map[string]any{"session": session, "image": image, "offset": offset})
}

// EnableUi switches Pi dialogs to the gateway-hosted structured UI.
func (w *Worker) EnableUi() (json.RawMessage, error) { return w.call("ui_enable", nil) }

// ActivateTerminal hands Pi dialogs back to the native PTY UI.
func (w *Worker) ActivateTerminal() error {
	if w.Exited() {
		return nil
	}
	_, err := w.call("ui_native", nil)
	return err
}

// Abort interrupts this session's running Pi turn.
func (w *Worker) Abort(session string) error {
	_, err := w.call("abort", map[string]any{"session": session})
	return err
}

// RespondUi answers one pending Pi dialog once.
func (w *Worker) RespondUi(dialogID string, value any) error {
	_, err := w.call("ui_response", map[string]any{"dialogId": dialogID, "value": value})
	return err
}

// Prompt delivers a message. A leading-slash command goes to the PTY as a
// native input line, so Pi owns slash execution; ordinary text rides the RPC
// and its disposition is relayed to the Hub.
func (w *Worker) Prompt(message string) (string, error) {
	if len(message) > 0 && message[0] == '/' {
		if err := w.WriteTerminal(message + "\r"); err != nil {
			return "", err
		}
		return "handled", nil
	}
	raw, err := w.call("prompt", map[string]any{"message": message})
	if err != nil {
		return "", err
	}
	var disposition string
	if json.Unmarshal(raw, &disposition) != nil {
		return "", errors.New("Pi disposition unavailable")
	}
	return disposition, nil
}

// Diagnostics is the worker's bounded stderr source. The sidecar reports
// through Pi's own diagnostics and events, never a separate stderr pipe.
func (w *Worker) Diagnostics() string { return "" }

// WriteTerminal sends input to the Go-owned PTY.
func (w *Worker) WriteTerminal(data string) error {
	if w.Exited() {
		return nil
	}
	w.mu.Lock()
	process := w.process
	w.mu.Unlock()
	if process == nil {
		return errors.New("Pi unavailable")
	}
	_, err := process.Pty().Write([]byte(data))
	return err
}

// ResizeTerminal resizes the Go-owned PTY.
func (w *Worker) ResizeTerminal(cols, rows int) error {
	if w.Exited() {
		return nil
	}
	w.mu.Lock()
	process := w.process
	w.mu.Unlock()
	if process == nil {
		return errors.New("Pi unavailable")
	}
	return process.Pty().Resize(cols, rows)
}

// dropConnection closes the RPC socket only. The sidecar exits when its socket
// closes, which is the application-level control step of the termination
// order; the process is never signalled first.
func (w *Worker) dropConnection() {
	w.mu.Lock()
	conn := w.conn
	w.conn = nil
	w.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
	w.closeListener()
}

// StopAndWait terminates the worker in the normative order and waits for it to
// be gone.
func (w *Worker) StopAndWait() error {
	w.mu.Lock()
	process := w.process
	w.mu.Unlock()
	if process == nil {
		return nil
	}
	return TerminateWorker(process, w.dropConnection, w.idleExit, nil)
}

// Stop requests a shutdown without waiting for the whole order.
func (w *Worker) Stop() {
	w.dropConnection()
	w.mu.Lock()
	process := w.process
	w.mu.Unlock()
	if process == nil {
		return
	}
	if pty := process.Pty(); pty != nil {
		_ = pty.Close()
	}
	process.ForceKill()
}

// nodePathPinned is the operator's node pin, if any.
func (w *Worker) nodePathPinned() string { return w.nodePath }

func randomToken(size int) (string, error) {
	buffer := make([]byte, size)
	if _, err := rand.Read(buffer); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buffer), nil
}
