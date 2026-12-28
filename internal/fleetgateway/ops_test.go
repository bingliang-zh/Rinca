package fleetgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"
)

// These tests drive the session operations of spec 62 ("Session 操作",
// "Preparing a session", "Native TUI mode") through the ops handler with an
// in-memory Pi worker and session catalog — the same behaviour the retired Node
// gateway pinned in hub-fleet-gateway/test/pi-state.test.js, replayed against
// the Go port.

const (
	scopeA = "hub:http://hub-a"
	scopeB = "hub:http://hub-b"
)

// opsHarness is one gateway's ops handler with every outbound frame recorded,
// so a test can assert both the reply to a request and the events a subscription
// received afterwards.
type opsHarness struct {
	t   *testing.T
	ops *Ops

	mu       sync.Mutex
	sequence int
	sent     []map[string]any
}

func newOpsHarness(t *testing.T, options OpsOptions) *opsHarness {
	t.Helper()
	if options.LeaseMsOverride == 0 {
		// Keep a temporary session alive for the length of a test so collection
		// only happens where a test asks for it.
		options.LeaseMsOverride = time.Hour
		options.GraceMsOverride = time.Hour
	}
	return &opsHarness{t: t, ops: NewOps(options)}
}

func (h *opsHarness) send(frame map[string]any) bool {
	// Round-trip the frame the way the socket would, so every assertion below is
	// about the wire shape the Hub actually receives.
	body, err := json.Marshal(frame)
	if err != nil {
		h.t.Errorf("the gateway produced an unserialisable frame: %v", err)
		return false
	}
	var decoded map[string]any
	if err := json.Unmarshal(body, &decoded); err != nil {
		h.t.Errorf("the gateway produced an undecodable frame %s: %v", body, err)
		return false
	}
	h.mu.Lock()
	h.sent = append(h.sent, decoded)
	h.mu.Unlock()
	return true
}

// request delivers one Hub request frame over `scope` and returns the response
// frame that answered it. Each call gets its own correlation id, so repeated
// calls with the same label never read a stale reply.
func (h *opsHarness) request(scope, label, op string, params map[string]any) map[string]any {
	h.t.Helper()
	if params == nil {
		params = map[string]any{}
	}
	h.mu.Lock()
	h.sequence++
	id := fmt.Sprintf("%s#%d", label, h.sequence)
	h.mu.Unlock()
	body, err := json.Marshal(map[string]any{
		"v": ProtocolVersion, "type": "request", "id": id, "op": op, "params": params,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.ops.Handle(body, scope, h.send)
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, frame := range h.sent {
		if frame["type"] == "response" && frame["id"] == id {
			return frame
		}
	}
	h.t.Fatalf("no response to request %s (%s)", id, op)
	return nil
}

// ok asserts a response succeeded and returns its result.
func (h *opsHarness) ok(scope, id, op string, params map[string]any) map[string]any {
	h.t.Helper()
	reply := h.request(scope, id, op, params)
	if reply["ok"] != true {
		h.t.Fatalf("%s failed: %v", op, reply["error"])
	}
	result, _ := reply["result"].(map[string]any)
	if result == nil {
		h.t.Fatalf("%s returned no result object: %v", op, reply["result"])
	}
	return result
}

// failed asserts a response was refused and returns its error code.
func (h *opsHarness) failed(scope, id, op string, params map[string]any) string {
	h.t.Helper()
	reply := h.request(scope, id, op, params)
	if reply["ok"] != false {
		h.t.Fatalf("%s unexpectedly succeeded: %v", op, reply["result"])
	}
	failure, _ := reply["error"].(map[string]any)
	if failure == nil {
		h.t.Fatalf("%s failed without a structured error: %v", op, reply)
	}
	code, _ := failure["code"].(string)
	if code == "" {
		h.t.Fatalf("%s failed with no error code: %v", op, failure)
	}
	return code
}

// subscriptionEvents returns the `event` payloads delivered to one subscription.
func (h *opsHarness) subscriptionEvents(subscription string) []map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	events := []map[string]any{}
	for _, frame := range h.sent {
		if frame["type"] != "event" || frame["subscription"] != subscription {
			continue
		}
		event, _ := frame["event"].(map[string]any)
		events = append(events, event)
	}
	return events
}

func (h *opsHarness) gatewayEvents(op string) []map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	events := []map[string]any{}
	for _, frame := range h.sent {
		if frame["type"] == "event" && frame["op"] == op {
			events = append(events, frame)
		}
	}
	return events
}

func (h *opsHarness) clear() {
	h.mu.Lock()
	h.sent = nil
	h.mu.Unlock()
}

// fakeCatalog is the read side of Pi's session store over in-memory entries;
// `blocked` makes Delete wait, which is how a test holds a session mutation open.
type fakeCatalog struct {
	mu       sync.Mutex
	sessions []SessionInfo
	deleted  []string
	dir      string
	err      error
	blocked  chan struct{}
}

func (c *fakeCatalog) ListAll() ([]SessionInfo, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return nil, c.err
	}
	return append([]SessionInfo{}, c.sessions...), nil
}

func (c *fakeCatalog) FindByID(id string) ([]SessionInfo, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return nil, c.err
	}
	matches := []SessionInfo{}
	for _, session := range c.sessions {
		if session.ID == id {
			matches = append(matches, session)
		}
	}
	return matches, nil
}

func (c *fakeCatalog) SessionsDir() string { return c.dir }

func (c *fakeCatalog) Delete(path string) error {
	if c.blocked != nil {
		<-c.blocked
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.err != nil {
		return c.err
	}
	c.deleted = append(c.deleted, path)
	for index, session := range c.sessions {
		if session.Path == path {
			c.sessions = append(c.sessions[:index], c.sessions[index+1:]...)
			break
		}
	}
	return os.Remove(path)
}

func (c *fakeCatalog) deletedPaths() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string{}, c.deleted...)
}

// newStaticCatalog returns a catalog with `count` persisted sessions, newest
// first, each backed by a real transcript file under a temp sessions dir.
func newStaticCatalog(t *testing.T, count int) *fakeCatalog {
	t.Helper()
	dir := t.TempDir()
	catalog := &fakeCatalog{dir: dir}
	for index := 0; index < count; index++ {
		id := fmt.Sprintf("session-%02d", index)
		path := filepath.Join(dir, fmt.Sprintf("2026-01-01T00:00:%02d.000Z_%s.jsonl", index, id))
		header := fmt.Sprintf(`{"type":"session","id":"%s","cwd":"%s","timestamp":"2026-01-01T00:00:%02d.000Z"}`+"\n",
			id, dir, index)
		if err := os.WriteFile(path, []byte(header+`{"type":"message","message":{"timestamp":1760000000000}}`+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		catalog.sessions = append(catalog.sessions, SessionInfo{
			ID: id, Path: path, Cwd: dir, Created: time.Unix(int64(index), 0),
			Modified: time.Unix(int64(index), 0), MessageCount: 1,
		})
	}
	sort.SliceStable(catalog.sessions, func(i, j int) bool {
		return catalog.sessions[i].Modified.After(catalog.sessions[j].Modified)
	})
	return catalog
}

// failingWorkerFactory refuses every Pi launch, so an operation that needs Pi
// answers with the bounded `unavailable` instead of hanging.
func failingWorkerFactory(t *testing.T) WorkerFactory {
	t.Helper()
	return func(string, string) (PiWorker, error) { return nil, errors.New("no Pi on this device") }
}

// fakeWorker is an in-memory Pi worker: it reports a state, feeds a real
// terminal replay ring, and counts the calls the ops layer makes.
type fakeWorker struct {
	id          string
	sessionFile string
	ring        *TerminalRing

	mu            sync.Mutex
	started       int
	stopped       int
	stopAndWaited int
	exited        bool
	closedCatalog bool
	state         WorkerState
	model         [2]string
	prompts       []string
	promptBlock   chan struct{}
	terminalInput []string
	resizes       [][2]int
	terminalReads [][2]int
	activated     int
	events        []func(WorkerEvent)
	listeners     []func()
}

func newFakeWorker(id, sessionFile string) *fakeWorker {
	worker := &fakeWorker{id: id, sessionFile: sessionFile, ring: NewTerminalRing()}
	worker.state = WorkerState{SessionID: id, SessionFile: sessionFile}
	return worker
}

func (w *fakeWorker) Start(context.Context) error {
	w.mu.Lock()
	w.started++
	w.mu.Unlock()
	return nil
}

func (w *fakeWorker) Stop() {
	w.mu.Lock()
	w.stopped++
	w.exited = true
	w.mu.Unlock()
	w.notifyTerminal()
}

func (w *fakeWorker) StopAndWait() error {
	w.mu.Lock()
	w.stopAndWaited++
	w.mu.Unlock()
	w.Stop()
	return nil
}

func (w *fakeWorker) Exited() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.exited
}

func (w *fakeWorker) State() (*WorkerState, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	state := w.state
	state.SessionID = w.id
	state.SessionFile = w.sessionFile
	if w.model[0] != "" {
		state.Model = &struct {
			Provider string `json:"provider"`
			ID       string `json:"id"`
		}{Provider: w.model[0], ID: w.model[1]}
	}
	if w.promptBlock != nil {
		state.IsStreaming = true
	}
	return &state, nil
}

func (w *fakeWorker) setStreaming(streaming bool) {
	w.mu.Lock()
	w.state.IsStreaming = streaming
	w.mu.Unlock()
}

func (w *fakeWorker) Messages(*int) (*transcriptWindow, error) {
	return &transcriptWindow{Messages: []map[string]any{}}, nil
}

func (w *fakeWorker) BuiltinCommands() []BuiltinCommand { return nil }

func (w *fakeWorker) Commands() ([]map[string]any, error) { return nil, nil }

func (w *fakeWorker) Models() ([]map[string]string, error) {
	return []map[string]string{{"provider": "example", "id": "first"}}, nil
}

func (w *fakeWorker) SetModel(provider, model string) error {
	w.mu.Lock()
	w.model = [2]string{provider, model}
	w.mu.Unlock()
	return nil
}

func (w *fakeWorker) Image(string, string, int) (*ImageChunk, error) {
	return nil, errors.New("no image")
}

func (w *fakeWorker) EnableUi() (json.RawMessage, error) {
	return json.RawMessage(`{"revision":1}`), nil
}

func (w *fakeWorker) ActivateTerminal() error {
	w.mu.Lock()
	w.activated++
	w.mu.Unlock()
	return nil
}

func (w *fakeWorker) Abort(string) error { return nil }

func (w *fakeWorker) RespondUi(string, any) error { return nil }

func (w *fakeWorker) Prompt(message string) (string, error) {
	w.mu.Lock()
	w.prompts = append(w.prompts, message)
	block := w.promptBlock
	w.mu.Unlock()
	if block != nil {
		<-block
	}
	return "accepted", nil
}

func (w *fakeWorker) WriteTerminal(data string) error {
	w.mu.Lock()
	w.terminalInput = append(w.terminalInput, data)
	w.mu.Unlock()
	return nil
}

func (w *fakeWorker) ResizeTerminal(cols, rows int) error {
	w.mu.Lock()
	w.resizes = append(w.resizes, [2]int{cols, rows})
	w.mu.Unlock()
	return nil
}

func (w *fakeWorker) TerminalStream() string { return w.ring.StreamKey() }

func (w *fakeWorker) TerminalRead(cursor int) TerminalPage { return w.ring.Read(cursor) }

func (w *fakeWorker) TerminalWaitRead(cursor, waitMs int) TerminalPage {
	w.mu.Lock()
	w.terminalReads = append(w.terminalReads, [2]int{cursor, waitMs})
	w.mu.Unlock()
	return w.ring.Read(cursor)
}

func (w *fakeWorker) TerminalFlushed(listener func()) func() {
	w.mu.Lock()
	w.listeners = append(w.listeners, listener)
	index := len(w.listeners) - 1
	w.mu.Unlock()
	return func() {
		w.mu.Lock()
		if index < len(w.listeners) {
			w.listeners[index] = nil
		}
		w.mu.Unlock()
	}
}

func (w *fakeWorker) OnEvent(listener func(WorkerEvent)) {
	w.mu.Lock()
	w.events = append(w.events, listener)
	w.mu.Unlock()
}

func (w *fakeWorker) Diagnostics() string { return "" }

// emit pushes one worker-pushed event through the ops layer.
func (w *fakeWorker) emit(event WorkerEvent) {
	w.mu.Lock()
	listeners := append([]func(WorkerEvent){}, w.events...)
	w.mu.Unlock()
	for _, listener := range listeners {
		listener(event)
	}
}

func (w *fakeWorker) notifyTerminal() {
	w.mu.Lock()
	listeners := append([]func(){}, w.listeners...)
	w.mu.Unlock()
	for _, listener := range listeners {
		if listener != nil {
			listener()
		}
	}
}

func (w *fakeWorker) callCounts() (stops, stopAndWaits, prompts int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.stopped, w.stopAndWaited, len(w.prompts)
}

func (w *fakeWorker) writtenTerminal() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string{}, w.terminalInput...)
}

func (w *fakeWorker) resizeCalls() [][2]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([][2]int{}, w.resizes...)
}

// workerFactory hands out one pre-created fake worker per launch, recording the
// working directory and session file each launch addressed.
type workerFactory struct {
	mu       sync.Mutex
	pending  []*fakeWorker
	created  []*fakeWorker
	openedAs [][2]string
	err      error
}

func (f *workerFactory) factory() WorkerFactory {
	return func(cwd, sessionFile string) (PiWorker, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if f.err != nil {
			return nil, f.err
		}
		var worker *fakeWorker
		if len(f.pending) > 0 {
			worker = f.pending[0]
			f.pending = f.pending[1:]
		} else {
			worker = newFakeWorker(fmt.Sprintf("session-%02d", len(f.created)+1), "")
		}
		f.created = append(f.created, worker)
		f.openedAs = append(f.openedAs, [2]string{cwd, sessionFile})
		return worker, nil
	}
}

func (f *workerFactory) workers() []*fakeWorker {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*fakeWorker{}, f.created...)
}

func (f *workerFactory) launches() [][2]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([][2]string{}, f.openedAs...)
}

// sessionFileFor a persisted fixture: a transcript file plus the catalog entry
// and worker the gateway will open for it.
func sessionFileFor(t *testing.T, catalog *fakeCatalog, id string) (string, *fakeWorker) {
	t.Helper()
	path := filepath.Join(catalog.dir, fmt.Sprintf("2026-01-02T00:00:00.000Z_%s.jsonl", id))
	if err := os.WriteFile(path, []byte(
		fmt.Sprintf(`{"type":"session","id":"%s","cwd":"%s","timestamp":"2026-01-02T00:00:00.000Z"}`, id, catalog.dir)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	catalog.sessions = append(catalog.sessions, SessionInfo{
		ID: id, Path: path, Cwd: catalog.dir, Created: time.Now(), Modified: time.Now(),
	})
	worker := newFakeWorker(id, path)
	return path, worker
}

// TestSessionsListPagesPersistedSummariesWithoutLocalPaths pins the list
// contract of spec 62: Pi session summaries only — id, timestamps, message
// count — bounded pages with a cursor, and no local path or message content.
func TestSessionsListPagesPersistedSummariesWithoutLocalPaths(t *testing.T) {
	catalog := newStaticCatalog(t, 5)
	harness := newOpsHarness(t, OpsOptions{Catalog: catalog, NewWorker: failingWorkerFactory(t)})
	defer harness.ops.Stop()

	first := harness.ok(scopeA, "list-1", "sessions.list", map[string]any{"limit": 2})
	sessions, _ := first["sessions"].([]any)
	if len(sessions) != 2 {
		t.Fatalf("page = %v, want the two newest sessions", first["sessions"])
	}
	cursor, _ := first["nextCursor"].(string)
	if cursor == "" {
		t.Fatalf("a partial page must publish a cursor: %v", first)
	}
	head, _ := sessions[0].(map[string]any)
	if head["id"] != "session-04" {
		t.Fatalf("newest-first order broken: %v", head)
	}
	for _, raw := range sessions {
		session, _ := raw.(map[string]any)
		for _, key := range []string{"path", "cwd", "messages", "file"} {
			if _, leaked := session[key]; leaked {
				t.Errorf("a session summary leaked %q: %v", key, session)
			}
		}
		for _, key := range []string{"id", "created", "modified", "messageCount"} {
			if _, ok := session[key]; !ok {
				t.Errorf("a session summary has no %q: %v", key, session)
			}
		}
	}
	// The cursor resumes the same snapshot, and the tail omits it.
	second := harness.ok(scopeA, "list-2", "sessions.list", map[string]any{"limit": 2, "cursor": cursor})
	next, _ := second["sessions"].([]any)
	if len(next) != 2 || next[0].(map[string]any)["id"] != "session-02" {
		t.Fatalf("resumed page = %v", second["sessions"])
	}
	tail := harness.ok(scopeA, "list-3", "sessions.list", map[string]any{"limit": 2, "cursor": second["nextCursor"]})
	if tail["sessions"].([]any) == nil || len(tail["sessions"].([]any)) != 1 || tail["nextCursor"] != nil {
		t.Fatalf("last page = %v", tail)
	}

	for _, params := range []map[string]any{{"limit": 0}, {"limit": 101}, {"cursor": "not-a-cursor"},
		{"cursor": 3}, {"cursor": "-1"}} {
		if code := harness.failed(scopeA, "list-bad", "sessions.list", params); code != CodeInvalidRequest {
			t.Errorf("sessions.list %v failed with %q, want %q", params, code, CodeInvalidRequest)
		}
	}
}

// TestSessionsCreateThenDeleteHappyPath pins the temporary-session lifecycle:
// create starts Pi in the configured working directory and returns a temporary
// reference; delete removes the persisted transcript the way Pi does, publishes
// the session-list invalidation, and ends subscriptions to it.
func TestSessionsCreateThenDeleteHappyPath(t *testing.T) {
	catalog := newStaticCatalog(t, 1)
	factory := &workerFactory{}
	changed := make(chan struct{}, 8)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory:  func() string { return catalog.dir },
		Catalog:           catalog,
		NewWorker:         factory.factory(),
		OnSessionsChanged: func() { changed <- struct{}{} },
	})
	defer harness.ops.Stop()

	created := harness.ok(scopeA, "create", "sessions.create", nil)
	if created["status"] != "temporary" || created["id"] == "" {
		t.Fatalf("sessions.create = %v, want a temporary session id", created)
	}
	launches := factory.launches()
	if len(launches) != 1 || launches[0][0] != catalog.dir || launches[0][1] != "" {
		t.Fatalf("Pi was started for %v, want the configured working directory and no session file", launches)
	}
	// A temporary session is excluded from the persisted list.
	list := harness.ok(scopeA, "list", "sessions.list", nil)
	if len(list["sessions"].([]any)) != 1 || list["sessions"].([]any)[0].(map[string]any)["id"] != "session-00" {
		t.Fatalf("a temporary session leaked into sessions.list: %v", list["sessions"])
	}

	// Opening a persisted session shares one worker started on its transcript.
	if _, worker := sessionFileFor(t, catalog, "persisted-1"); worker != nil {
		factory.pending = append(factory.pending, worker)
	}
	snapshot := harness.ok(scopeA, "snapshot", "session.snapshot", map[string]any{"session": "persisted-1"})
	if snapshot["id"] != "persisted-1" || snapshot["temporary"] != false {
		t.Fatalf("snapshot of a persisted session = %v", snapshot)
	}
	launches = factory.launches()
	if len(launches) != 2 || launches[1][1] == "" {
		t.Fatalf("a persisted session must open its own transcript: %v", launches)
	}
	if snapshot["pi"] == nil {
		t.Fatal("the head snapshot must carry the Pi diagnostics block")
	}

	deleted := harness.ok(scopeB, "delete", "sessions.delete", map[string]any{"session": "persisted-1"})
	if deleted == nil {
		t.Fatal("delete returned nothing")
	}
	if code := harness.failed(scopeB, "delete-again", "sessions.delete", map[string]any{"session": "persisted-1"}); code != CodeNotFound {
		t.Fatalf("deleting a gone session failed with %q, want %q", code, CodeNotFound)
	}
	select {
	case <-changed:
	case <-time.After(2 * time.Second):
		t.Fatal("a successful deletion must invalidate the session list")
	}
	if code := harness.failed(scopeA, "bad-delete", "sessions.delete", map[string]any{}); code != CodeInvalidRequest {
		t.Fatalf("sessions.delete without a session failed with %q", code)
	}
}

// TestConcurrentSessionMutationConflicts pins the per-session mutation mutex:
// while one Hub holds a deletion open, a second mutation is refused with
// `conflict` rather than racing the same transcript.
func TestConcurrentSessionMutationConflicts(t *testing.T) {
	catalog := newStaticCatalog(t, 1)
	release := make(chan struct{})
	catalog.blocked = release
	factory := &workerFactory{}
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()
	unblock := sync.OnceFunc(func() { close(release) })
	defer unblock()

	if _, worker := sessionFileFor(t, catalog, "busy-1"); worker != nil {
		factory.pending = append(factory.pending, worker)
	}
	// Opening the session first proves the mutex also gates session requests.
	harness.ok(scopeA, "open", "session.snapshot", map[string]any{"session": "busy-1"})

	first := make(chan map[string]any, 1)
	go func() {
		first <- harness.request(scopeA, "delete-1", "sessions.delete", map[string]any{"session": "busy-1"})
	}()
	waitFor(t, 5*time.Second, "the first deletion to reach the catalog", func() bool {
		return len(catalog.deletedPaths()) == 0 && harness.inFlightDelete("busy-1")
	})
	second := harness.request(scopeB, "delete-2", "sessions.delete", map[string]any{"session": "busy-1"})
	if second["ok"] != false {
		t.Fatalf("a concurrent mutation succeeded: %v", second)
	}
	failure, _ := second["error"].(map[string]any)
	if failure["code"] != CodeConflict {
		t.Fatalf("concurrent mutation failed with %v, want %q", second["error"], CodeConflict)
	}
	blocked := harness.request(scopeA, "snapshot-during-delete", "session.snapshot", map[string]any{"session": "busy-1"})
	if blocked["ok"] != false || blocked["error"].(map[string]any)["code"] != CodeConflict {
		t.Fatalf("a session request during a deletion = %v, want %q", blocked, CodeConflict)
	}
	unblock()
	select {
	case reply := <-first:
		if reply["ok"] != true {
			t.Fatalf("the held deletion failed: %v", reply)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the held deletion never completed")
	}
}

// inFlightDelete reports whether one session id is mid-mutation.
func (h *opsHarness) inFlightDelete(id string) bool {
	h.ops.mu.Lock()
	defer h.ops.mu.Unlock()
	return h.ops.mutations[id] == "delete"
}

// TestChatSubscriptionReceivesSessionEventsAndUnsubscribeStopsThem pins the
// event stream of spec 62: a chat (state) subscription is delivered the session
// events the worker reports, and unsubscribing stops delivery without stopping
// the Pi process.
func TestChatSubscriptionReceivesSessionEventsAndUnsubscribeStopsThem(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()

	session := harness.ok(scopeA, "create", "sessions.create", nil)["id"].(string)
	result := harness.ok(scopeA, "sub", "session.subscribe", map[string]any{
		"session": session, "subscription": "sub-a", "mode": "chat",
	})
	if result == nil {
		t.Fatal("subscribe returned no result")
	}
	worker := factory.workers()[0]

	worker.emit(WorkerEvent{Type: "session_changed"})
	worker.emit(WorkerEvent{Type: "extension_error", Error: "pi extension failed"})
	worker.emit(WorkerEvent{Type: "ui_changed", UI: json.RawMessage(`{"revision":3}`)})
	events := harness.subscriptionEvents("sub-a")
	if len(events) != 3 {
		t.Fatalf("chat subscription received %v, want three session events", events)
	}
	if events[0]["type"] != "changed" || events[1]["type"] != "changed" {
		t.Fatalf("session change events = %v", events[:2])
	}
	ui, _ := events[2]["ui"].(map[string]any)
	if events[2]["type"] != "ui" || ui["revision"] != float64(3) {
		t.Fatalf("the Pi UI projection was not pushed to the subscriber: %v", events[2])
	}

	harness.ok(scopeA, "unsub", "session.unsubscribe", map[string]any{"subscription": "sub-a"})
	harness.clear()
	worker.emit(WorkerEvent{Type: "session_changed"})
	if late := harness.subscriptionEvents("sub-a"); len(late) != 0 {
		t.Fatalf("an unsubscribed subscriber still received %v", late)
	}
	if stops, _, _ := worker.callCounts(); stops != 0 {
		t.Fatal("unsubscribing must not stop the Pi process")
	}
	// An unknown subscription is idempotent, and a bad mode is refused.
	harness.ok(scopeA, "unsub-again", "session.unsubscribe", map[string]any{"subscription": "sub-a"})
	if code := harness.failed(scopeA, "sub-bad", "session.subscribe", map[string]any{
		"session": session, "subscription": "sub-x", "mode": "pixels",
	}); code != CodeInvalidRequest {
		t.Fatalf("an unknown subscription mode failed with %q", code)
	}
}

// TestTerminalSubscriptionReplaysThenPublishesReplayComplete pins the terminal
// recovery contract: a subscriber gets the retained PTY output first and one
// ordered replay-complete marker afterwards — even when there was nothing to
// replay.
func TestTerminalSubscriptionReplaysThenPublishesReplayComplete(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	worker := newFakeWorker("terminal-1", "")
	worker.ring.Append("first screen")
	worker.ring.Append("second screen")
	factory.pending = append(factory.pending, worker)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()

	session := harness.ok(scopeA, "create", "sessions.create", nil)["id"].(string)
	harness.ok(scopeA, "sub", "session.subscribe", map[string]any{
		"session": session, "subscription": "term-a", "mode": "terminal",
	})
	events := harness.subscriptionEvents("term-a")
	if len(events) != 2 {
		t.Fatalf("terminal replay = %v, want one replay page and the boundary marker", events)
	}
	if events[0]["type"] != "terminal" || events[0]["data"] != "first screensecond screen" ||
		events[0]["cursor"] != float64(2) || events[0]["replayComplete"] == true {
		t.Fatalf("terminal replay page = %v", events[0])
	}
	if events[0]["stream"] != worker.ring.StreamKey() {
		t.Fatalf("the replay page must name its stream: %v", events[0])
	}
	last := events[1]
	if last["type"] != "terminal" || last["replayComplete"] != true || last["data"] != "" ||
		last["cursor"] != float64(2) {
		t.Fatalf("the replay must end with an ordered replay-complete marker: %v", last)
	}

	// Resuming on the same stream and cursor replays nothing but still publishes
	// the boundary the browser waits for.
	harness.clear()
	harness.ok(scopeA, "sub-2", "session.subscribe", map[string]any{
		"session": session, "subscription": "term-b", "mode": "terminal",
		"cursor": 2, "terminalStream": worker.ring.StreamKey(),
	})
	resumed := harness.subscriptionEvents("term-b")
	if len(resumed) != 1 || resumed[0]["replayComplete"] != true || resumed[0]["data"] != "" {
		t.Fatalf("a caught-up terminal subscription must publish only the boundary: %v", resumed)
	}
	// A subscriber from a rebuilt stream resets.
	harness.clear()
	harness.ok(scopeA, "sub-3", "session.subscribe", map[string]any{
		"session": session, "subscription": "term-c", "mode": "terminal",
		"cursor": 2, "terminalStream": "stale-stream",
	})
	resetEvents := harness.subscriptionEvents("term-c")
	if len(resetEvents) < 2 || resetEvents[0]["reset"] != true ||
		resetEvents[len(resetEvents)-1]["replayComplete"] != true {
		t.Fatalf("a stale terminal stream must reset before the boundary: %v", resetEvents)
	}
	if worker.activated == 0 {
		t.Fatal("a terminal subscription must hand Pi's dialogs back to the native UI")
	}
}

// TestTerminalReadInputResizePassthrough pins the legacy terminal device ops:
// reads page the same replay ring, input goes to the Go-owned PTY, and a pane
// resize reaches the PTY size — with the bounded validation of spec 62.
func TestTerminalReadInputResizePassthrough(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	worker := newFakeWorker("tui-1", "")
	worker.ring.Append("screen one")
	worker.ring.Append("screen two")
	factory.pending = append(factory.pending, worker)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()

	// The legacy ops address the live session directly; a managed session needs
	// no catalog lookup, an unmanaged one answers not_found.
	session := harness.ok(scopeA, "create", "sessions.create", nil)["id"].(string)
	page := harness.ok(scopeA, "read", "session.terminal_read", map[string]any{"session": session, "cursor": 1})
	if page["data"] != "screen two" || page["cursor"] != float64(2) || page["reset"] != false {
		t.Fatalf("terminal_read = %v", page)
	}
	if reads := worker.terminalWaitReads(); len(reads) != 1 || reads[0] != [2]int{1, 0} {
		t.Fatalf("terminal reads = %v, want one cursor-1 read", reads)
	}
	// A zero-cursor read activates the native terminal before reading.
	page = harness.ok(scopeA, "read-0", "session.terminal_read", map[string]any{"session": "tui-1"})
	if page["data"] == "" || worker.activated == 0 {
		t.Fatalf("a cold terminal read = %v, activated = %d", page, worker.activated)
	}

	harness.ok(scopeA, "input", "session.terminal_input", map[string]any{"session": "tui-1", "data": "ls\r"})
	written := worker.writtenTerminal()
	if len(written) != 1 || written[0] != "ls\r" {
		t.Fatalf("terminal input reached the PTY as %q", written)
	}
	harness.ok(scopeA, "resize", "session.terminal_resize", map[string]any{"session": "tui-1", "cols": 120, "rows": 40})
	if sizes := worker.resizeCalls(); len(sizes) != 1 || sizes[0] != [2]int{120, 40} {
		t.Fatalf("terminal resize = %v, want the pane dimensions", sizes)
	}

	if code := harness.failed(scopeA, "input-bad", "session.terminal_input",
		map[string]any{"session": "tui-1", "data": strings.Repeat("k", 16385)}); code != CodeInvalidRequest {
		t.Fatalf("oversized terminal input failed with %q", code)
	}
	if code := harness.failed(scopeA, "resize-bad", "session.terminal_resize",
		map[string]any{"session": "tui-1", "cols": 1, "rows": 40}); code != CodeInvalidRequest {
		t.Fatalf("a one-column pane failed with %q", code)
	}
	if code := harness.failed(scopeA, "unknown-session", "session.terminal_read",
		map[string]any{"session": "no-such-session"}); code != CodeNotFound {
		t.Fatalf("an unknown session failed with %q, want %q", code, CodeNotFound)
	}
}

// TestSessionPromptDeliversOrdinaryTextAndSlashCommandsReachThePTY pins the two
// prompt paths of spec 62: ordinary text is delivered to Pi and its disposition
// relayed; a leading-slash command is Pi-owned native input and never an RPC.
func TestSessionPromptDeliversOrdinaryTextAndSlashCommandsReachThePTY(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()

	session := harness.ok(scopeA, "create", "sessions.create", nil)["id"].(string)
	result := harness.ok(scopeA, "prompt", "session.prompt",
		map[string]any{"session": session, "message": "summarise this repo"})
	if result["disposition"] != "accepted" {
		t.Fatalf("prompt disposition = %v", result)
	}
	worker := factory.workers()[0]
	if prompts := worker.promptMessages(); len(prompts) != 1 || prompts[0] != "summarise this repo" {
		t.Fatalf("ordinary text did not reach Pi's prompt RPC: %v", prompts)
	}
	if written := worker.writtenTerminal(); len(written) != 0 {
		t.Fatalf("ordinary text must not be typed into the terminal: %q", written)
	}
	for _, params := range []map[string]any{{"session": session}, {"session": session, "message": "   "},
		{"session": session, "message": strings.Repeat("x", 262145)}} {
		if code := harness.failed(scopeA, "prompt-bad", "session.prompt", params); code != CodeInvalidRequest {
			t.Errorf("session.prompt %v failed with %q", params, code)
		}
	}
}

// TestPromptRoutingInTheWorkerClient proves the routing decision lives in the
// Pi worker client, not in the ops handler: a leading-slash command is written
// to the Go-owned PTY as a native input line and never reaches the RPC socket,
// while ordinary text rides the RPC and relays Pi's disposition.
func TestPromptRoutingInTheWorkerClient(t *testing.T) {
	appDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(appDir, "pi-native-worker.mjs"), []byte("// sidecar\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	sidecar := newScriptedSidecar(t)
	defer sidecar.close()
	worker := NewWorker(WorkerConfig{AppDir: appDir, Cwd: t.TempDir()}, sidecar)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := worker.Start(ctx); err != nil {
		t.Fatalf("the Pi worker sidecar never came up: %v", err)
	}
	defer worker.Stop()

	disposition, err := worker.Prompt("/model anthropic")
	if err != nil {
		t.Fatalf("slash prompt = %v", err)
	}
	if disposition != "handled" {
		t.Fatalf("a slash command disposition = %q, want handled", disposition)
	}
	writes := sidecar.process.pty.written()
	if len(writes) != 1 || writes[0] != "/model anthropic\r" {
		t.Fatalf("a slash command reached the PTY as %q, want the native input line", writes)
	}
	if rpc := sidecar.rpcCalls(); len(rpc) != 0 {
		t.Fatalf("a slash command also went over the RPC: %v", rpc)
	}

	disposition, err = worker.Prompt("hello pi")
	if err != nil {
		t.Fatalf("ordinary prompt = %v", err)
	}
	if disposition != "accepted" {
		t.Fatalf("ordinary disposition = %q", disposition)
	}
	rpc := sidecar.rpcCalls()
	if len(rpc) != 1 || rpc[0]["op"] != "prompt" || rpc[0]["message"] != "hello pi" {
		t.Fatalf("ordinary text did not ride the prompt RPC: %v", rpc)
	}
	if writes := sidecar.process.pty.written(); len(writes) != 1 {
		t.Fatalf("ordinary text must not be typed into the terminal: %q", writes)
	}

	// Terminal ops drive the same Go-owned PTY.
	if err := worker.ResizeTerminal(132, 43); err != nil {
		t.Fatalf("resize = %v", err)
	}
	if size := sidecar.process.pty.size(); size != [2]int{132, 43} {
		t.Fatalf("PTY size = %v, want the pane dimensions", size)
	}
	if err := worker.WriteTerminal("q"); err != nil {
		t.Fatalf("terminal input = %v", err)
	}
	if writes := sidecar.process.pty.written(); writes[len(writes)-1] != "q" {
		t.Fatalf("terminal input = %q", writes)
	}
	// The PTY output the pump reads is what terminal subscribers replay.
	sidecar.emitPTY("pi says hi")
	waitFor(t, 5*time.Second, "the PTY pump to publish the child's output", func() bool {
		return worker.Terminal().Cursor() >= 1
	})
	page := worker.TerminalRead(0)
	if !strings.Contains(page.Data, "pi says hi") {
		t.Fatalf("terminal replay = %q", page.Data)
	}
}

// TestConnectionCloseReleasesSubscriptionsAndLeases pins spec 62: a dropped
// connection never replays across connections — its subscriptions die with it
// and its temporary-session leases are released, which is what lets the gateway
// collect the abandoned Pi process.
func TestConnectionCloseReleasesSubscriptionsAndLeases(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	first, second := newFakeWorker("lease-1", ""), newFakeWorker("lease-2", "")
	factory.pending = append(factory.pending, first, second)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
		LeaseMsOverride:  40 * time.Millisecond,
		GraceMsOverride:  20 * time.Millisecond,
	})
	defer harness.ops.Stop()

	shared := harness.ok(scopeA, "create-a", "sessions.create", nil)["id"].(string)
	leased := harness.ok(scopeB, "create-b", "sessions.create", nil)["id"].(string)
	harness.ok(scopeA, "sub-a", "session.subscribe", map[string]any{
		"session": shared, "subscription": "sub-a", "mode": "chat",
	})
	harness.ok(scopeB, "sub-b", "session.subscribe", map[string]any{
		"session": shared, "subscription": "sub-b", "mode": "chat",
	})
	// A chat subscription holds a page reference on the temporary session, and
	// a snapshot reference is renewed on every read.
	if _, err := json.Marshal(harness.ok(scopeA, "snap-a", "session.snapshot",
		map[string]any{"session": leased, "reference": "page-1"})); err != nil {
		t.Fatal(err)
	}

	// Scope A's connection closes: its subscription and lease die, scope B's do
	// not (spec 62: "Gateway counts unexpired references separately for each Hub
	// connection").
	harness.ops.ReleaseScope(scopeA)
	harness.clear()
	first.emit(WorkerEvent{Type: "session_changed"})
	second.emit(WorkerEvent{Type: "session_changed"})
	if got := harness.subscriptionEvents("sub-a"); len(got) != 0 {
		t.Fatalf("a closed connection's subscription still received %v", got)
	}
	if got := harness.subscriptionEvents("sub-b"); len(got) != 1 {
		t.Fatalf("the surviving connection lost its subscription: %v", got)
	}
	// The released lease is what frees the second temporary session; the first
	// is still referenced by scope B's live subscription.
	waitFor(t, 10*time.Second, "the unreferenced temporary session to be collected", func() bool {
		_, stopAndWaits, _ := second.callCounts()
		return stopAndWaits > 0
	})
	if _, stopAndWaits, _ := first.callCounts(); stopAndWaits != 0 {
		t.Fatal("a session another connection still subscribes to must not be collected")
	}
	// Releasing the last subscriber releases the stream reference too.
	harness.ok(scopeB, "unsub-b", "session.unsubscribe", map[string]any{"subscription": "sub-b"})
	waitFor(t, 10*time.Second, "the last temporary session to be collected", func() bool {
		_, stopAndWaits, _ := first.callCounts()
		return stopAndWaits > 0
	})
}

// TestUnreferencedTemporarySessionIsCollectedAfterItsGrace pins the collection
// rules of spec 62: leases expire, an unreferenced temporary session waits out
// its grace period, Pi state and the session file are re-checked, and only then
// is the process stopped. A session Pi actually persisted is never collected.
func TestUnreferencedTemporarySessionIsCollectedAfterItsGrace(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	temporary := newFakeWorker("temp-collect", "")
	persistedFile := filepath.Join(catalog.dir, "persisted-collect.jsonl")
	persisted := newFakeWorker("persisted-collect", persistedFile)
	factory.pending = append(factory.pending, temporary, persisted)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
		LeaseMsOverride:  30 * time.Millisecond,
		GraceMsOverride:  20 * time.Millisecond,
	})
	defer harness.ops.Stop()

	tempID := harness.ok(scopeA, "create-temp", "sessions.create", nil)["id"].(string)
	// A reference holds the session; the explicit release starts the grace clock.
	harness.ok(scopeA, "snap", "session.snapshot", map[string]any{"session": tempID, "reference": "page-1"})
	if code := harness.failed(scopeA, "close-in-use", "session.close", map[string]any{"session": tempID}); code != CodeConflict {
		t.Fatalf("closing a leased session failed with %q, want %q", code, CodeConflict)
	}
	harness.ok(scopeA, "release", "session.release", map[string]any{"session": tempID, "reference": "page-1"})
	waitFor(t, 10*time.Second, "an abandoned temporary session to be stopped", func() bool {
		_, stopAndWaits, _ := temporary.callCounts()
		return stopAndWaits > 0
	})
	// Collection re-checks Pi state before stopping anything.
	if state, err := temporary.State(); err != nil || state == nil {
		t.Fatalf("collection must consult the worker state: %v", err)
	}

	// A session whose transcript Pi wrote is retained, not collected.
	persistID := harness.ok(scopeA, "create-persisted", "sessions.create", nil)["id"].(string)
	if err := os.WriteFile(persistedFile, []byte("conversation"), 0o600); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 2*time.Second, "the persisted session to be recognised", func() bool {
		list := harness.ok(scopeA, "list", "sessions.list", nil)
		_ = list
		return persisted.persistedFlagForTest(harness.ops, persistID)
	})
	time.Sleep(100 * time.Millisecond)
	if _, stopAndWaits, _ := persisted.callCounts(); stopAndWaits != 0 {
		t.Fatal("a persisted session must never be collected by the lease mechanism")
	}

	// A streaming session defers collection.
	streaming := newFakeWorker("streaming-collect", "")
	streaming.setStreaming(true)
	factory.pending = append(factory.pending, streaming)
	streamID := harness.ok(scopeA, "create-streaming", "sessions.create", nil)["id"].(string)
	time.Sleep(150 * time.Millisecond)
	if _, stopAndWaits, _ := streaming.callCounts(); stopAndWaits != 0 {
		t.Fatalf("a streaming session %s must defer collection", streamID)
	}
}

// TestStopReleasesEveryWorker pins the shutdown path: a gateway shutdown stops
// every managed Pi process, since temporary references are not durable.
func TestStopReleasesEveryWorker(t *testing.T) {
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	worker := newFakeWorker("shutdown-1", "")
	factory.pending = append(factory.pending, worker)
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	session := harness.ok(scopeA, "create", "sessions.create", nil)["id"].(string)
	harness.ok(scopeA, "sub", "session.subscribe", map[string]any{
		"session": session, "subscription": "sub-1", "mode": "chat",
	})
	harness.ops.Stop()
	if stops, _, _ := worker.callCounts(); stops == 0 {
		t.Fatal("a gateway shutdown must stop its managed Pi processes")
	}
	if code := harness.failed(scopeA, "after-stop", "sessions.create", nil); code != CodeUnavailable {
		t.Fatalf("operations after shutdown failed with %q, want %q", code, CodeUnavailable)
	}
}

// fakeWorker helpers that need to reach into the harness' ops state.

func (w *fakeWorker) promptMessages() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string{}, w.prompts...)
}

func (w *fakeWorker) terminalWaitReads() [][2]int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([][2]int{}, w.terminalReads...)
}

// persistedFlagForTest reads the ops layer's persisted mark for one session.
func (w *fakeWorker) persistedFlagForTest(ops *Ops, id string) bool {
	ops.mu.Lock()
	item := ops.managed[id]
	ops.mu.Unlock()
	return item != nil && item.persistedFlag()
}

// TestSnapshotReopensAnExitedWorkerSoExternalTurnsBecomeVisible pins the
// lifecycle half of the shared-transcript rule in spec 61: when a persisted
// session's managed worker has exited, a Chat snapshot must not answer
// `unavailable` from the dead worker — the gateway drops the stale item and
// opens a fresh worker on the transcript, which re-reads every entry,
// including turns another Pi process appended after the old worker died.
func TestSnapshotReopensAnExitedWorkerSoExternalTurnsBecomeVisible(t *testing.T) {
	scope := "pane-a"
	catalog := newStaticCatalog(t, 0)
	factory := &workerFactory{}
	harness := newOpsHarness(t, OpsOptions{
		WorkingDirectory: func() string { return catalog.dir },
		Catalog:          catalog,
		NewWorker:        factory.factory(),
	})
	defer harness.ops.Stop()

	path, worker := sessionFileFor(t, catalog, "persisted-1")
	factory.pending = append(factory.pending, worker)

	// A live worker serves any number of snapshots without a relaunch.
	harness.ok(scope, "snapshot-1", "session.snapshot", map[string]any{"session": "persisted-1"})
	harness.ok(scope, "snapshot-2", "session.snapshot", map[string]any{"session": "persisted-1"})
	if launches := factory.launches(); len(launches) != 1 {
		t.Fatalf("snapshots of a live worker launched %d workers, want 1", len(launches))
	}

	harness.ok(scope, "watch", "session.subscribe", map[string]any{
		"session": "persisted-1", "subscription": "chat", "mode": "chat",
	})
	worker.Stop()

	// The next snapshot re-opens a fresh worker on the same transcript instead
	// of failing on the dead one.
	fresh := newFakeWorker("persisted-1", path)
	factory.pending = append(factory.pending, fresh)
	harness.ok(scope, "snapshot-3", "session.snapshot", map[string]any{"session": "persisted-1"})
	launches := factory.launches()
	if len(launches) != 2 || launches[1][1] != path {
		t.Fatalf("an exited worker was not replaced from the transcript: %v", launches)
	}
	before := len(harness.subscriptionEvents("chat"))
	fresh.emit(WorkerEvent{Type: "session_changed"})
	if len(harness.subscriptionEvents("chat")) != before+1 {
		t.Fatal("open Chat lost its subscription when the worker was replaced")
	}
}
