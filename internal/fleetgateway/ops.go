// The Pi session operations the Hub requests over the device connection: a
// port of the retired Node gateway's createPiHandler (spec 62 "Session
// operations" and "Preparing a session").
//
// Shape of the port: one managed worker per Pi session, shared by every Hub
// connection; per-session mutation mutex; browser leases on temporary sessions
// with a five-minute lease and a two-minute grace period; subscriptions scoped
// to one connection and released when that connection closes; a terminal
// subscriber gets an ordered replay and a final `replayComplete` marker; and
// every reply stays inside the bounded error vocabulary of spec 62.
//
// The worker is an injectable seam (piWorker), so the semantics are testable
// with a fake worker and a fake PTY.

package fleetgateway

import (
	"context"
	"encoding/json"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"time"
)

const (
	// LeaseMs is how long a browser page reference keeps a temporary session
	// alive without renewal (spec 62).
	LeaseMs = 300000
	// GraceMs is how long an unreferenced temporary session waits before the
	// gateway collects it.
	GraceMs = 120000
	// initialReferenceGrace covers a lost `sessions.create` reply.
	initialReferenceGrace = 120000
	// maxSubscriptionsPerConnection bounds one connection's fan-out.
	maxSubscriptionsPerConnection = 128
	// maxReferencesPerSession bounds lease bookkeeping per session.
	maxReferencesPerSession = 256
	// sessionWatcherDebounce is the coalescing window of the Pi session watcher.
	sessionWatcherDebounce = 250 * time.Millisecond
)

var referencePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)
var sessionListCursor = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})$`)

// WorkerFactory opens one Pi worker. The gateway injects the real sidecar
// launcher; tests inject a fake worker.
type WorkerFactory func(cwd, sessionFile string) (PiWorker, error)

// PiWorker is the session-operations view of one Pi worker process.
type PiWorker interface {
	Start(ctx context.Context) error
	Stop()
	StopAndWait() error
	Exited() bool
	State() (*WorkerState, error)
	Messages(before *int) (*transcriptWindow, error)
	Commands() ([]map[string]any, error)
	Models() ([]map[string]string, error)
	SetModel(provider, model string) error
	Image(session, image string, offset int) (*ImageChunk, error)
	EnableUi() (json.RawMessage, error)
	ActivateTerminal() error
	Abort(session string) error
	RespondUi(dialogID string, value any) error
	Prompt(message string) (string, error)
	WriteTerminal(data string) error
	ResizeTerminal(cols, rows int) error
	TerminalStream() string
	TerminalRead(cursor int) TerminalPage
	TerminalWaitRead(cursor, waitMs int) TerminalPage
	TerminalFlushed(listener func()) func()
	OnEvent(listener func(WorkerEvent))
	Diagnostics() string
}

// OpsOptions wires the handler to the device it serves.
type OpsOptions struct {
	// WorkingDirectory is the configured Pi working directory for new sessions.
	WorkingDirectory func() string
	// Catalog resolves persisted Pi sessions from Pi's own layout.
	Catalog SessionCatalog
	// KanbanDBPath is the device-local verdict and order store shared with Pi agents.
	KanbanDBPath string
	// NewWorker opens one Pi worker for a working directory and optional
	// session file.
	NewWorker WorkerFactory
	// OnSessionsChanged publishes `sessions.changed` to every connected Hub.
	OnSessionsChanged func()
	// OnReplyCompleted forwards one completed Pi reply.
	OnReplyCompleted func(session, completionID string)
	// BuiltinCommands is the Pi installation's own slash-command catalog, as
	// the worker's Pi package publishes it. An unavailable catalog is reported
	// as a bounded diagnostic rather than an empty list, exactly as the Node
	// gateway did.
	BuiltinCommands func() ([]BuiltinCommand, error)
	// LeaseMsOverride and GraceMsOverride exist for focused tests.
	LeaseMsOverride time.Duration
	GraceMsOverride time.Duration
}

// Ops is the Pi operations handler of this device.
type Ops struct {
	options       OpsOptions
	leaseMs       time.Duration
	graceMs       time.Duration
	mu            sync.Mutex
	managed       map[string]*sessionItem
	opening       map[string]chan struct{}
	mutations     map[string]string
	subscriptions map[string]map[string]*subscription
	stopped       bool
	probeRunning  bool
}

// sessionItem is one managed Pi session: its worker, its leases, and its
// subscriptions.
type sessionItem struct {
	ops     *Ops
	id      string
	worker  PiWorker
	catalog SessionInfo

	mu             sync.Mutex
	persisted      bool
	closing        bool
	busy           bool
	references     map[string]map[string]int64
	streams        map[*subscription]bool
	events         boundedEvents
	commands       []map[string]any
	changes        map[*sessionChange]bool
	unreferencedAt time.Time
	collectTimer   *time.Timer
	sessionFile    string
}

// sessionChange is one chat subscriber's live listener, boxed so the
// subscription can detach exactly the listener it registered.
type sessionChange struct {
	listener func(map[string]any)
}

// subscription is one Hub connection's view of one session.
type subscription struct {
	chatID  string // Chat follows a persisted session across worker replacement; terminal replay does not.
	scope   string
	id      string
	item    *sessionItem
	publish func(event map[string]any)
	stop    func()
	replay  func()
	deleted func()
	remove  func()
}

// NewOps builds the operations handler.
func NewOps(options OpsOptions) *Ops {
	lease := time.Duration(LeaseMs) * time.Millisecond
	if options.LeaseMsOverride > 0 {
		lease = options.LeaseMsOverride
	}
	grace := time.Duration(GraceMs) * time.Millisecond
	if options.GraceMsOverride > 0 {
		grace = options.GraceMsOverride
	}
	return &Ops{
		options:       options,
		leaseMs:       lease,
		graceMs:       grace,
		managed:       map[string]*sessionItem{},
		opening:       map[string]chan struct{}{},
		mutations:     map[string]string{},
		subscriptions: map[string]map[string]*subscription{},
	}
}

// SendReply delivers one frame; a false return means the transport dropped it
// (backpressure), exactly as the Node gateway's send callback behaved.
type SendReply func(frame map[string]any) bool

// Handle answers one request frame on the connection identified by `scope`.
func (o *Ops) Handle(raw []byte, scope string, send SendReply) {
	request, err := DecodeRequest(raw)
	if err != nil {
		return
	}
	params, err := decodeParams(request.Params)
	if err != nil {
		send(FailureFrame(request.ID, CodeInvalidRequest, "Invalid request"))
		return
	}
	reply := func(result any, failure *ErrorBody) {
		send(ResponseFrame(request.ID, result, failure))
	}
	fail := func(code, message string) {
		reply(nil, &ErrorBody{Code: code, Message: message})
	}
	switch request.Op {
	case "sessions.list":
		reply(o.sessionsList(params))
	case "kanban.move", "kanban.order":
		reply(o.kanbanMutation(request.Op, params))
	case "sessions.create":
		reply(o.sessionsCreate(scope, send))
	case "sessions.delete":
		reply(o.sessionsDelete(params))
	case "session.subscribe":
		o.subscribe(request.ID, scope, params, send)
		return
	case "session.unsubscribe":
		o.unsubscribe(scope, stringField(params, "subscription"))
		reply(map[string]any{}, nil)
	case "pi.get_state":
		reply(o.piState())
	case "session.release", "session.models", "session.set_model", "session.snapshot",
		"session.prompt", "session.abort", "session.close", "session.image",
		"session.ui_enable", "session.ui_response", "session.terminal_read",
		"session.terminal_input", "session.terminal_resize":
		o.sessionRequest(request, scope, params, send)
		return
	default:
		fail(CodeUnsupported, "Unsupported operation")
	}
}

// initialCommandCatalog is the session's command catalog before the worker
// reports its own: the installed Pi package's built-in slash commands. The
// second result says whether that catalog was readable: an installation that
// does not expose it gets the bounded "catalog unavailable" diagnostic instead
// (spec 62: capability, not package version, decides compatibility).
func (o *Ops) initialCommandCatalog() ([]map[string]any, bool) {
	if o.options.BuiltinCommands == nil {
		return emptyCommandCatalog(), false
	}
	commands, err := o.options.BuiltinCommands()
	if err != nil {
		return emptyCommandCatalog(), false
	}
	return projectBuiltinCommands(commands), true
}

// sessionsList returns one bounded page of persisted session summaries plus the
// device-local Kanban projection. No local path or message content leaves here.
func (o *Ops) sessionsList(params map[string]any) (any, *ErrorBody) {
	limit, ok := paramInt(params, "limit", 50, 1, 100)
	if !ok {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid pagination"}
	}
	cursor, ok := paramString(params, "cursor", 16, false)
	if !ok {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid pagination"}
	}
	if cursor == "" {
		cursor = "0"
	}
	if !sessionListCursor.MatchString(cursor) {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid pagination"}
	}
	if o.options.Catalog == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Sessions unavailable"}
	}
	all, err := o.options.Catalog.ListAll()
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Sessions unavailable"}
	}
	if raw, present := params["cursor"]; present {
		if _, isString := raw.(string); !isString {
			return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid pagination"}
		}
	}
	offset, _ := strconv.Atoi(cursor)
	board, err := o.kanbanProjection(all)
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Sessions unavailable"}
	}
	page := []map[string]any{}
	for _, session := range sliceRange(all, offset, limit) {
		entry := map[string]any{
			"id":           session.ID,
			"created":      session.Created.UTC().Format(time.RFC3339Nano),
			"modified":     session.Modified.UTC().Format(time.RFC3339Nano),
			"messageCount": session.MessageCount,
		}
		if session.Name != "" {
			entry["name"] = truncate(session.Name, 256)
		}
		row, ok := board[session.ID]
		if !ok {
			row.status = "todo"
		}
		entry["status"] = row.status
		if row.pinned {
			entry["position"] = row.position
		}
		page = append(page, entry)
	}
	var next any
	if offset+limit < len(all) {
		next = strconv.Itoa(offset + limit)
	}
	return map[string]any{"sessions": page, "nextCursor": next}, nil
}

func sliceRange(values []SessionInfo, offset, limit int) []SessionInfo {
	if offset >= len(values) {
		return nil
	}
	end := offset + limit
	if end > len(values) {
		end = len(values)
	}
	return values[offset:end]
}

// sessionsCreate starts Pi in the configured working directory and returns the
// temporary session reference. The session becomes persisted only once Pi
// writes its first conversation.
func (o *Ops) sessionsCreate(scope string, send SendReply) (any, *ErrorBody) {
	if o.isStopped() {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	cwd := ""
	if o.options.WorkingDirectory != nil {
		cwd = o.options.WorkingDirectory()
	}
	if cwd == "" || !filepath.IsAbs(cwd) || o.options.NewWorker == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	if err := mkdirAll(cwd); err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	item, err := o.openWorker(cwd, "", true)
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	// The worker's RPC reader can deliver a session event before the state
	// response. Its listener needs item.mu, so never hold it across this RPC.
	state, err := item.worker.State()
	if err != nil || state == nil || state.SessionID == "" {
		o.discard(item)
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	if _, taken := o.lookupManaged(state.SessionID); taken {
		o.discard(item)
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session creation unavailable"}
	}
	// The command catalog reads the item under its own lock, so discovery runs
	// before the bookkeeping critical section.
	o.discoverCommands(item)
	item.mu.Lock()
	item.id = state.SessionID
	item.sessionFile = state.SessionFile
	item.references = map[string]map[string]int64{}
	item.unreferencedAt = time.Now()
	o.manage(state.SessionID, item)
	o.scheduleCollectLocked(item, o.graceMs)
	item.mu.Unlock()
	return map[string]any{"id": state.SessionID, "status": "temporary"}, nil
}

// sessionsDelete removes one persisted session the way Pi does, publishes the
// session-list invalidation, and ends subscriptions to the deleted session with
// a session-not-found result.
func (o *Ops) sessionsDelete(params map[string]any) (any, *ErrorBody) {
	id, ok := paramString(params, "session", 256, true)
	if !ok {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid session mutation"}
	}
	conflict := &ErrorBody{Code: CodeConflict, Message: "Session is busy or has changed"}
	o.mu.Lock()
	if _, busy := o.mutations[id]; busy {
		o.mu.Unlock()
		return nil, conflict
	}
	o.mutations[id] = "delete"
	item := o.managed[id]
	o.mu.Unlock()
	defer func() {
		o.mu.Lock()
		delete(o.mutations, id)
		o.mu.Unlock()
		if item != nil {
			for _, subscription := range o.subscriptionsOf(item) {
				subscription.deleted()
				o.unsubscribe(subscription.scope, subscription.id)
			}
		}
		if o.options.OnSessionsChanged != nil {
			o.options.OnSessionsChanged()
		}
	}()
	if o.options.Catalog == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session mutation unavailable"}
	}
	matches, err := o.options.Catalog.FindByID(id)
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session mutation unavailable"}
	}
	if len(matches) == 0 {
		return nil, &ErrorBody{Code: CodeNotFound, Message: "Session not found"}
	}
	if len(matches) != 1 {
		return nil, conflict
	}
	if err := o.options.Catalog.Delete(matches[0].Path); err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session mutation unavailable"}
	}
	return map[string]any{}, nil
}

// piState answers the Hub's ephemeral diagnostic probe with a throwaway worker.
func (o *Ops) piState() (any, *ErrorBody) {
	if o.options.NewWorker == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Pi state unavailable"}
	}
	o.mu.Lock()
	running := o.probeRunning
	if running {
		o.mu.Unlock()
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Pi is busy"}
	}
	o.probeRunning = true
	o.mu.Unlock()
	defer func() {
		o.mu.Lock()
		o.probeRunning = false
		o.mu.Unlock()
	}()
	worker, err := o.options.NewWorker(o.workingDirectory(), "")
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Pi state unavailable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := worker.Start(ctx); err != nil {
		worker.Stop()
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Pi state unavailable"}
	}
	defer worker.Stop()
	state, err := worker.State()
	if err != nil || state == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Pi state unavailable"}
	}
	var probe map[string]any
	if raw, err := json.Marshal(state); err == nil {
		_ = json.Unmarshal(raw, &probe)
	}
	return probe, nil
}

// deleting reports whether one session is mid-deletion.
func (o *Ops) deleting(id string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.mutations[id] == "delete"
}

// probeRunning serializes the ephemeral Pi state probes.
func (o *Ops) workingDirectory() string {
	if o.options.WorkingDirectory == nil {
		return ""
	}
	return o.options.WorkingDirectory()
}
