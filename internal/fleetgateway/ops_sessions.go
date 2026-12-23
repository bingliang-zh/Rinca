// The session-scoped Pi operations and the subscription, lease and collection
// machinery (spec 62: "Session 操作", "Preparing a session", "Reading a Pi
// session", "Native TUI mode").

package fleetgateway

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// sessionRequest dispatches every operation that addresses one session.
func (o *Ops) sessionRequest(request RequestFrame, scope string, params map[string]any, send SendReply) {
	fail := func(code, message string) {
		send(FailureFrame(request.ID, code, message))
	}
	reply := func(result any, failure *ErrorBody) {
		send(ResponseFrame(request.ID, result, failure))
	}
	id, ok := paramString(params, "session", 256, true)
	if !ok {
		fail(CodeInvalidRequest, "Invalid session")
		return
	}
	o.mu.Lock()
	if o.mutations[id] == "delete" {
		o.mu.Unlock()
		fail(CodeConflict, "Session is being deleted")
		return
	}
	item := o.managed[id]
	o.mu.Unlock()
	if request.Op == "session.snapshot" || (request.Op == "session.terminal_read" && intOr(params["cursor"], 0) == 0) {
		item = o.liveSession(id, item)
	}
	if item == nil && (request.Op == "session.snapshot" || request.Op == "session.terminal_read") {
		opened, err := o.openSession(id)
		if err != nil {
			fail(CodeUnavailable, "Session unavailable")
			return
		}
		item = opened
	}
	if item == nil {
		fail(CodeNotFound, "Session not found")
		return
	}
	if item.closingFlag() {
		fail(CodeUnavailable, "Session unavailable")
		return
	}
	switch request.Op {
	case "session.image":
		image, ok := paramString(params, "image", 128, true)
		offset, okOffset := paramInt(params, "offset", -1, 0, MaxImageBytes-1)
		if !ok || !okOffset || !ImageID.MatchString(image) || offset%ImageChunkBytes != 0 {
			fail(CodeInvalidRequest, "Invalid image request")
			return
		}
		chunk, err := item.worker.Image(id, image, offset)
		if err != nil || chunk == nil || item.closingFlag() || o.deleting(id) {
			fail(CodeNotFound, "Image not found")
			return
		}
		reply(map[string]any{"mimeType": chunk.MimeType, "bytes": chunk.Bytes, "data": chunk.Data}, nil)
		return
	case "session.abort":
		if err := item.worker.Abort(id); err != nil {
			fail(CodeUnavailable, "Pi interruption unavailable")
			return
		}
		reply(map[string]any{}, nil)
		return
	case "session.ui_enable":
		ui, err := item.worker.EnableUi()
		if err != nil {
			fail(CodeUnavailable, "Local UI unavailable")
			return
		}
		var snapshot any
		if len(ui) > 0 {
			_ = json.Unmarshal(ui, &snapshot)
		}
		reply(snapshot, nil)
		return
	case "session.ui_response":
		dialogID, ok := paramString(params, "dialogId", 128, true)
		value := params["value"]
		valueOK := value == nil
		switch typed := value.(type) {
		case bool:
			valueOK = true
		case string:
			valueOK = len(typed) <= 262144
		}
		if !ok || !valueOK {
			fail(CodeInvalidRequest, "Invalid dialog response")
			return
		}
		if err := item.worker.RespondUi(dialogID, value); err != nil {
			fail(CodeConflict, "Dialog is no longer available")
			return
		}
		reply(map[string]any{}, nil)
		return
	case "session.terminal_read":
		cursor, ok := paramInt(params, "cursor", 0, 0, 1<<53)
		if !ok {
			fail(CodeInvalidRequest, "Invalid terminal cursor")
			return
		}
		wait, ok := paramInt(params, "wait", 0, 0, 1000)
		if !ok {
			fail(CodeInvalidRequest, "Invalid terminal wait")
			return
		}
		if cursor == 0 {
			_ = item.worker.ActivateTerminal()
		}
		reply(item.worker.TerminalWaitRead(cursor, wait), nil)
		return
	case "session.terminal_input":
		data, ok := params["data"].(string)
		if !ok || len(data) > 16384 {
			fail(CodeInvalidRequest, "Invalid terminal input")
			return
		}
		if err := item.worker.ActivateTerminal(); err != nil {
			fail(CodeUnavailable, "Terminal input unavailable")
			return
		}
		if item.closingFlag() || o.deleting(id) {
			fail(CodeConflict, "Session is being deleted")
			return
		}
		if err := item.worker.WriteTerminal(data); err != nil {
			fail(CodeUnavailable, "Terminal input unavailable")
			return
		}
		reply(map[string]any{}, nil)
		return
	case "session.terminal_resize":
		cols, okCols := paramInt(params, "cols", 0, 2, 500)
		rows, okRows := paramInt(params, "rows", 0, 2, 300)
		if !okCols || !okRows {
			fail(CodeInvalidRequest, "Invalid terminal size")
			return
		}
		if err := item.worker.ResizeTerminal(cols, rows); err != nil {
			fail(CodeUnavailable, "Terminal unavailable")
			return
		}
		reply(map[string]any{}, nil)
		return
	}
	reference := ""
	if value, present := params["reference"]; present {
		text, ok := value.(string)
		if !ok || !referencePattern.MatchString(text) {
			fail(CodeInvalidRequest, "Invalid reference")
			return
		}
		reference = text
	}
	if request.Op == "session.release" {
		if reference == "" {
			fail(CodeInvalidRequest, "Invalid reference")
			return
		}
		item.releaseReference(scope, reference)
		reply(map[string]any{}, nil)
		return
	}
	if request.Op == "session.models" {
		models, err := item.worker.Models()
		if err != nil {
			fail(CodeUnavailable, "Models unavailable")
			return
		}
		rows := make([]map[string]string, 0, len(models))
		for index, model := range models {
			if index >= 1000 {
				break
			}
			rows = append(rows, map[string]string{"provider": model["provider"], "id": model["id"]})
		}
		reply(map[string]any{"models": rows}, nil)
		return
	}
	if request.Op == "session.snapshot" {
		reply(o.snapshot(item, id, scope, reference, params))
		return
	}
	// The remaining operations mutate the session and need the mutex.
	if !item.acquireBusy() {
		fail(CodeConflict, "Session is busy")
		return
	}
	defer item.releaseBusy()
	if request.Op == "session.close" && item.references != nil && item.prune() > 0 {
		fail(CodeConflict, "Session is in use")
		return
	}
	switch request.Op {
	case "session.set_model":
		provider, okProvider := paramString(params, "provider", 256, true)
		model, okModel := paramString(params, "model", 256, true)
		if !okProvider || !okModel {
			fail(CodeInvalidRequest, "Invalid model")
			return
		}
		state, err := item.worker.State()
		if err != nil || state == nil {
			fail(CodeUnavailable, "Session unavailable")
			return
		}
		if state.IsStreaming {
			fail(CodeConflict, "Session is busy")
			return
		}
		if err := item.worker.SetModel(provider, model); err != nil {
			fail(CodeUnavailable, "Session unavailable")
			return
		}
		reply(map[string]any{}, nil)
		return
	case "session.prompt":
		message, ok := params["message"].(string)
		if !ok || len(message) == 0 || len(trimSpace(message)) == 0 || len(message) > 262144 {
			fail(CodeInvalidRequest, "Invalid message")
			return
		}
		disposition, err := item.worker.Prompt(message)
		if err != nil {
			item.pushEvent(err.Error())
			fail(CodeUnavailable, "Session unavailable")
			return
		}
		reply(map[string]any{"disposition": disposition}, nil)
		return
	case "session.close":
		state, err := item.worker.State()
		if err != nil || state == nil {
			fail(CodeUnavailable, "Session unavailable")
			return
		}
		if state.IsStreaming {
			fail(CodeConflict, "Session is busy")
			return
		}
		if state.SessionFile != "" && fileExists(state.SessionFile) {
			fail(CodeConflict, "Session has already started")
			return
		}
		if item.references != nil && item.prune() > 0 {
			fail(CodeConflict, "Session is in use")
			return
		}
		item.setClosing(true)
		item.worker.Stop()
		o.mu.Lock()
		if o.managed[id] == item {
			delete(o.managed, id)
		}
		o.mu.Unlock()
		reply(map[string]any{}, nil)
		return
	}
	fail(CodeUnsupported, "Unsupported operation")
}

// snapshot answers `session.snapshot`: the session state, a bounded message
// page, pending queues, and — only on the head page — the bounded Pi
// diagnostics block (spec 62 "Reading a Pi session").
func (o *Ops) snapshot(item *sessionItem, id, scope, reference string, params map[string]any) (any, *ErrorBody) {
	if reference != "" && !item.persistedFlag() {
		if failure := item.takeReference(scope, reference, o.leaseMs); failure != nil {
			return nil, failure
		}
	}
	state, err := item.worker.State()
	if err != nil || state == nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session unavailable"}
	}
	before, valid := paramString(params, "before", 64, false)
	if !valid {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid cursor"}
	}
	var rawBefore *int
	if before != "" {
		index, _, err := cursorParts(before)
		if err != nil {
			return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid cursor"}
		}
		rawBefore = &index
	}
	window, err := fetchTranscriptWindow(item.worker, rawBefore)
	if err == ErrInvalidCursor {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid cursor"}
	}
	if err != nil {
		return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session unavailable"}
	}
	if item.closingFlag() || o.deleting(id) {
		return nil, &ErrorBody{Code: CodeConflict, Message: "Session is being deleted"}
	}
	// Messages typed into a running Pi wait in the steering/follow-up queues
	// until Pi consumes them; expose them so Chat shows the pending text.
	steering := stringList(state.Steering, 20, 2048)
	followUp := stringList(state.FollowUp, 20, 2048)
	hasQueued := len(steering) > 0 || len(followUp) > 0
	if state.SessionID != "" && state.SessionID != id {
		if _, taken := o.lookupManaged(state.SessionID); taken && state.SessionID != id {
			return nil, &ErrorBody{Code: CodeUnavailable, Message: "Session unavailable"}
		}
		o.mu.Lock()
		if o.managed[id] == item {
			delete(o.managed, id)
		}
		o.managed[state.SessionID] = item
		o.mu.Unlock()
		item.mu.Lock()
		item.id = state.SessionID
		item.persisted = false
		if item.references == nil {
			item.references = map[string]map[string]int64{}
		}
		if len(item.references) == 0 {
			item.unreferencedAt = time.Now()
		}
		item.mu.Unlock()
	}
	if !item.persistedFlag() && state.SessionFile != "" && fileExists(state.SessionFile) {
		item.setPersisted(true)
	}
	var piBlock map[string]any
	if before == "" {
		piBlock = map[string]any{
			"commands":    item.commandCatalog(),
			"diagnostics": tail(CleanDiagnostic(item.worker.Diagnostics()), 8192),
			"events":      item.events.all(),
		}
		if state.SessionVersion != nil {
			piBlock["sessionVersion"] = *state.SessionVersion
		}
		if len(state.UI) > 0 {
			var ui any
			if json.Unmarshal(state.UI, &ui) == nil {
				piBlock["ui"] = ui
			}
		}
	}
	page, err := windowPage(window, before, jsonBytes(piBlock))
	if err != nil {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Invalid cursor"}
	}
	result := map[string]any{
		"id":        state.SessionID,
		"streaming": state.IsStreaming,
		"temporary": !item.persistedFlag(),
	}
	if state.SessionName != "" {
		result["name"] = truncate(state.SessionName, 256)
	}
	if state.Model != nil {
		result["model"] = map[string]string{"provider": state.Model.Provider, "id": state.Model.ID}
	}
	if state.ThinkingLevel != "" {
		result["thinkingLevel"] = state.ThinkingLevel
	}
	if hasQueued {
		result["queued"] = map[string]any{"steering": steering, "followUp": followUp}
	}
	if piBlock != nil {
		result["pi"] = piBlock
	}
	result["messages"] = page.Messages
	result["before"] = page.Before
	return result, nil
}

// subscribe attaches one Hub subscription to a session, in chat (state) or
// terminal mode, and follows the no-gap rule: the reply is sent first, then the
// buffered replay (terminal) or the live events (chat).
func (o *Ops) subscribe(id, scope string, params map[string]any, send SendReply) {
	fail := func(code, message string) {
		send(FailureFrame(id, code, message))
	}
	session, okSession := paramString(params, "session", 256, true)
	subscriptionID, okSubscription := params["subscription"].(string)
	if !okSession || !okSubscription || !referencePattern.MatchString(subscriptionID) {
		fail(CodeInvalidRequest, "Invalid session subscription")
		return
	}
	mode, _ := params["mode"].(string)
	// The Hub's browser transport names the non-terminal mode "chat"; "state"
	// is the same mode under its protocol name.
	if mode != "chat" && mode != "state" && mode != "terminal" {
		fail(CodeInvalidRequest, "Invalid session subscription")
		return
	}
	cursor, okCursor := paramInt(params, "cursor", 0, 0, 1<<53)
	if !okCursor {
		fail(CodeInvalidRequest, "Invalid session subscription")
		return
	}
	terminalStream, okStream := paramString(params, "terminalStream", 64, false)
	if !okStream {
		fail(CodeInvalidRequest, "Invalid session subscription")
		return
	}
	o.mu.Lock()
	if _, busy := o.mutations[session]; busy {
		o.mu.Unlock()
		fail(CodeConflict, "Session mutation in progress")
		return
	}
	previous := o.managed[session]
	group := o.subscriptions[scope]
	if len(group) >= maxSubscriptionsPerConnection || group[subscriptionID] != nil {
		o.mu.Unlock()
		fail(CodeUnavailable, "Subscription unavailable")
		return
	}
	o.mu.Unlock()

	if mode != "terminal" || cursor == 0 {
		o.liveSession(session, previous)
	}
	item, err := o.openSession(session)
	if err != nil {
		fail(CodeUnavailable, "Subscription unavailable")
		return
	}
	if item == nil {
		fail(CodeNotFound, "Session not found")
		return
	}
	if item.closingFlag() || o.isStopped() {
		return
	}
	if mode == "terminal" {
		if err := item.worker.ActivateTerminal(); err != nil {
			fail(CodeUnavailable, "Subscription unavailable")
			return
		}
	}
	if item.closingFlag() || o.isStopped() {
		return
	}
	publish := func(event map[string]any) {
		send(SessionEventFrame(subscriptionID, event))
	}
	stream := &subscription{
		scope:   scope,
		id:      subscriptionID,
		item:    item,
		publish: publish,
		deleted: func() { publish(map[string]any{"type": "deleted"}) },
	}
	if mode == "terminal" {
		key := item.worker.TerminalStream()
		reset := terminalStream != "" && terminalStream != key
		next := cursor
		if reset {
			next = 0
		}
		flush := func() {
			for {
				output := item.worker.TerminalRead(next)
				next = output.Cursor
				if output.Data != "" || output.Reset || output.Exited || reset {
					publish(map[string]any{
						"type": "terminal", "reset": reset || output.Reset, "data": output.Data,
						"cursor": output.Cursor, "stream": key, "exited": output.Exited,
					})
				}
				reset = false
				if output.Data == "" || output.Exited {
					return
				}
			}
		}
		stream.stop = item.worker.TerminalFlushed(flush)
		stream.replay = func() {
			flush()
			// The ordered replay boundary the browser waits for before it
			// accepts input, published even when there was no output.
			publish(map[string]any{
				"type": "terminal", "reset": false, "data": "", "cursor": next,
				"stream": key, "replayComplete": true,
			})
		}
	} else {
		stream.chatID = session
		stream.bindChat(item)
	}
	// A live subscription holds its temporary session, exactly as a browser page
	// reference does (spec 62: "An active logical subscription holds a temporary
	// session reference until it is removed"): without this the lease collector
	// would stop a Pi process a Hub is still watching.
	item.addStream(stream)
	o.mu.Lock()
	group = o.subscriptions[scope]
	if group == nil {
		group = map[string]*subscription{}
		o.subscriptions[scope] = group
	}
	if current := o.managed[session]; stream.chatID != "" && current != nil && current != item && item.worker.Exited() {
		stream.bindChat(current)
	}
	group[subscriptionID] = stream
	stream.remove = func() { o.unsubscribe(scope, subscriptionID) }
	o.mu.Unlock()
	item.markReferenced()
	send(ResponseFrame(id, map[string]any{}, nil))
	if stream.replay != nil {
		stream.replay()
	}
}

// Keep the Hub subscription, but move its listeners to the replacement worker.
func (stream *subscription) bindChat(item *sessionItem) {
	if stream.stop != nil {
		stream.stop()
		stream.item.dropStream(stream)
		item.addStream(stream)
	}
	stream.item = item
	change := &sessionChange{listener: stream.publish}
	stop := item.worker.TerminalFlushed(func() {
		if item.worker.Exited() {
			stream.publish(map[string]any{"type": "changed"})
		}
	})
	item.addChange(change)
	stream.stop = func() { item.removeChange(change); stop() }
}

// unsubscribe stops delivery to one subscription and releases the temporary
// session reference it held.
func (o *Ops) unsubscribe(scope, subscriptionID string) {
	if subscriptionID == "" {
		return
	}
	o.mu.Lock()
	group := o.subscriptions[scope]
	stream := group[subscriptionID]
	if stream != nil {
		delete(group, subscriptionID)
		if len(group) == 0 {
			delete(o.subscriptions, scope)
		}
	}
	o.mu.Unlock()
	if stream == nil {
		return
	}
	stream.stop()
	stream.item.dropStream(stream)
	if !stream.item.persistedFlag() {
		stream.item.prune()
	}
}

// subscriptionsOf lists one session's live subscriptions (used when a session
// is deleted or its transcript disappears).
func (o *Ops) subscriptionsOf(item *sessionItem) []*subscription {
	o.mu.Lock()
	defer o.mu.Unlock()
	found := []*subscription{}
	for _, group := range o.subscriptions {
		for _, stream := range group {
			if stream.item == item {
				found = append(found, stream)
			}
		}
	}
	return found
}

// ReleaseScope drops everything one Hub connection owned: subscriptions and
// temporary-session leases (spec 62: a disconnect never replays across
// connections).
func (o *Ops) ReleaseScope(scope string) {
	o.mu.Lock()
	ids := make([]string, 0, len(o.subscriptions[scope]))
	for id := range o.subscriptions[scope] {
		ids = append(ids, id)
	}
	items := make([]*sessionItem, 0, len(o.managed))
	for _, item := range o.managed {
		items = append(items, item)
	}
	o.mu.Unlock()
	for _, id := range ids {
		o.unsubscribe(scope, id)
	}
	for _, item := range items {
		if item.releaseScope(scope) && !item.persistedFlag() {
			item.prune()
		}
	}
}

// Stop shuts the gateway down: every subscription is released and every managed
// worker is asked to stop.
func (o *Ops) Stop() {
	o.mu.Lock()
	o.stopped = true
	scopes := make([]string, 0, len(o.subscriptions))
	for scope := range o.subscriptions {
		scopes = append(scopes, scope)
	}
	items := make([]*sessionItem, 0, len(o.managed))
	for _, item := range o.managed {
		items = append(items, item)
	}
	o.mu.Unlock()
	for _, scope := range scopes {
		o.ReleaseScope(scope)
	}
	for _, item := range items {
		item.cancelCollect()
		item.worker.Stop()
	}
	o.mu.Lock()
	o.managed = map[string]*sessionItem{}
	o.mu.Unlock()
}

// openSession resolves a persisted session ID through Pi's catalog and reuses
// or opens its managed worker. Concurrent opens share one startup.
func (o *Ops) openSession(id string) (*sessionItem, error) {
	if o.options.NewWorker == nil {
		return nil, fmt.Errorf("no Pi worker factory")
	}
	o.mu.Lock()
	if _, busy := o.mutations[id]; busy {
		o.mu.Unlock()
		return nil, fmt.Errorf("session mutation in progress")
	}
	if item := o.managed[id]; item != nil {
		o.mu.Unlock()
		return item, nil
	}
	if waiting, opening := o.opening[id]; opening {
		o.mu.Unlock()
		<-waiting
		o.mu.Lock()
		item := o.managed[id]
		o.mu.Unlock()
		if item == nil {
			return nil, fmt.Errorf("session unavailable")
		}
		return item, nil
	}
	done := make(chan struct{})
	o.opening[id] = done
	o.mu.Unlock()
	var item *sessionItem
	var openErr error
	func() {
		defer func() {
			o.mu.Lock()
			delete(o.opening, id)
			close(done)
			o.mu.Unlock()
		}()
		if o.options.Catalog == nil {
			openErr = fmt.Errorf("no session catalog")
			return
		}
		matches, err := o.options.Catalog.FindByID(id)
		if err != nil || len(matches) == 0 {
			openErr = nil
			return
		}
		if len(matches) != 1 {
			openErr = fmt.Errorf("ambiguous session")
			return
		}
		cwd := matches[0].Cwd
		if cwd == "" {
			cwd = o.workingDirectory()
		}
		opened, err := o.openWorker(cwd, matches[0].Path, false)
		if err != nil {
			openErr = err
			return
		}
		state, err := opened.worker.State()
		if err != nil || state == nil || state.SessionID != id || o.isStopped() {
			opened.worker.Stop()
			openErr = fmt.Errorf("session unavailable")
			return
		}
		opened.catalog = matches[0]
		opened.sessionFile = state.SessionFile
		opened.persisted = true
		opened.id = id
		o.mu.Lock()
		o.managed[id] = opened
		for _, group := range o.subscriptions {
			for _, stream := range group {
				if stream.chatID == id && stream.item.worker.Exited() {
					stream.bindChat(opened)
				}
			}
		}
		o.mu.Unlock()
		o.discoverCommands(opened)
		item = opened
	}()
	if openErr != nil {
		return nil, openErr
	}
	return item, nil
}

// openWorker starts one Pi worker and its bookkeeping, before it is registered
// under a session ID.
func (o *Ops) openWorker(cwd, sessionFile string, temporary bool) (*sessionItem, error) {
	worker, err := o.options.NewWorker(cwd, sessionFile)
	if err != nil {
		return nil, err
	}
	commands, catalogReady := o.initialCommandCatalog()
	item := &sessionItem{
		ops:        o,
		worker:     worker,
		persisted:  !temporary,
		references: map[string]map[string]int64{},
		streams:    map[*subscription]bool{},
		changes:    map[*sessionChange]bool{},
		commands:   commands,
	}
	if !catalogReady {
		// The session is still usable; only its command catalog is unknown.
		item.events.push("Pi native command catalog unavailable.")
	}
	if !temporary {
		item.references = nil
	}
	worker.OnEvent(func(event WorkerEvent) {
		if event.Type == "reply.completed" && !item.closingFlag() && o.options.OnReplyCompleted != nil {
			o.options.OnReplyCompleted(event.Session, event.CompletionID)
		}
		item.handleWorkerEvent(event)
	})
	if err := worker.Start(context.Background()); err != nil {
		worker.Stop()
		return nil, err
	}
	return item, nil
}

// discoverCommands adds the skill/prompt/extension catalog the worker reports;
// discovery failures never make a session unusable.
func (o *Ops) discoverCommands(item *sessionItem) {
	commands, err := item.worker.Commands()
	if err != nil {
		return
	}
	names := map[string]bool{}
	for _, command := range item.commandCatalog() {
		names[stringField(command, "name")] = true
	}
	added := item.commands
	for _, command := range commands {
		source := stringField(command, "source")
		name := stringField(command, "name")
		if (source != "skill" && source != "prompt" && source != "extension") || name == "" || names[name] {
			continue
		}
		if len(added) >= 100 {
			break
		}
		added = append(added, map[string]any{
			"name":        truncate(name, 128),
			"source":      source,
			"description": cleanCommandDescription(stringField(command, "description")),
			"status":      "ready",
		})
		names[name] = true
	}
	item.mu.Lock()
	item.commands = added
	item.mu.Unlock()
}

func (o *Ops) manage(id string, item *sessionItem) {
	o.mu.Lock()
	o.managed[id] = item
	o.mu.Unlock()
}

// Only persisted sessions can be resumed. Keep the old terminal ring for
// clients draining an exited process from a non-zero cursor.
func (o *Ops) liveSession(id string, item *sessionItem) *sessionItem {
	if item == nil || !item.worker.Exited() || !item.persistedFlag() || item.closingFlag() {
		return item
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.managed[id] == item {
		delete(o.managed, id)
	}
	return o.managed[id]
}

func (o *Ops) lookupManaged(id string) (*sessionItem, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	item, ok := o.managed[id]
	return item, ok
}

// discard drops a worker that never became a usable session.
func (o *Ops) discard(item *sessionItem) {
	item.cancelCollect()
	item.worker.Stop()
}

func (o *Ops) isStopped() bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.stopped
}

// scheduleCollect arms (or re-arms) the deferred collection of one temporary
// session. Persisted sessions are never collected.
func (o *Ops) scheduleCollect(item *sessionItem, delay time.Duration) {
	item.mu.Lock()
	defer item.mu.Unlock()
	o.scheduleCollectLocked(item, delay)
}

// scheduleCollectLocked is scheduleCollect with the session lock already held.
// The lease bookkeeping reaches collection from inside a locked region and the
// session mutex is not reentrant.
func (o *Ops) scheduleCollectLocked(item *sessionItem, delay time.Duration) {
	if delay < 0 {
		delay = 0
	}
	if item.persisted || item.closing || o.stopped {
		return
	}
	item.cancelCollectLocked()
	item.collectTimer = time.AfterFunc(delay, func() { o.collect(item) })
}

// collect stops an abandoned temporary session after re-checking Pi state and
// the session file, exactly as the Node gateway deferred collection for active
// operations, streaming, or a newly acquired reference.
func (o *Ops) collect(item *sessionItem) {
	item.mu.Lock()
	item.collectTimer = nil
	if item.persisted || item.busy || item.closing || o.stopped {
		item.mu.Unlock()
		return
	}
	if item.pruneLocked() > 0 {
		item.mu.Unlock()
		return
	}
	if item.unreferencedAt.IsZero() {
		item.unreferencedAt = time.Now()
	}
	wait := o.graceMs - time.Since(item.unreferencedAt)
	if wait > 0 {
		item.mu.Unlock()
		o.scheduleCollect(item, wait)
		return
	}
	if item.worker.Exited() {
		o.mu.Lock()
		if o.managed[item.id] == item {
			delete(o.managed, item.id)
		}
		o.mu.Unlock()
		item.mu.Unlock()
		return
	}
	item.busy = true
	item.mu.Unlock()

	err := o.collectCheck(item)

	item.mu.Lock()
	item.busy = false
	if err != nil {
		item.closing = false
		item.mu.Unlock()
		o.scheduleCollect(item, 25*time.Millisecond)
		return
	}
	if item.persisted {
		item.unreferencedAt = time.Time{}
	}
	item.mu.Unlock()
}

// collectCheck is the deferred collection decision, run without the item lock.
func (o *Ops) collectCheck(item *sessionItem) error {
	state, err := item.worker.State()
	if err != nil {
		return err
	}
	if state.IsStreaming {
		return nil
	}
	if state.SessionFile != "" && fileExists(state.SessionFile) {
		item.mu.Lock()
		item.persisted = true
		item.unreferencedAt = time.Time{}
		item.mu.Unlock()
		return nil
	}
	item.mu.Lock()
	references := item.pruneLocked()
	recent := !item.unreferencedAt.IsZero() && time.Since(item.unreferencedAt) < o.graceMs
	item.mu.Unlock()
	if references > 0 || recent {
		o.scheduleCollect(item, o.graceMs)
		return nil
	}
	item.setClosing(true)
	if err := item.worker.StopAndWait(); err != nil {
		return err
	}
	o.mu.Lock()
	if o.managed[item.id] == item {
		delete(o.managed, item.id)
	}
	o.mu.Unlock()
	return nil
}

// sessionItem is one managed session's bookkeeping.

func (item *sessionItem) persistedFlag() bool {
	item.mu.Lock()
	defer item.mu.Unlock()
	return item.persisted
}

func (item *sessionItem) setPersisted(value bool) {
	item.mu.Lock()
	item.persisted = value
	if value {
		item.unreferencedAt = time.Time{}
	}
	item.mu.Unlock()
}

func (item *sessionItem) closingFlag() bool {
	item.mu.Lock()
	defer item.mu.Unlock()
	return item.closing
}

func (item *sessionItem) setClosing(value bool) {
	item.mu.Lock()
	item.closing = value
	item.mu.Unlock()
}

func (item *sessionItem) acquireBusy() bool {
	item.mu.Lock()
	defer item.mu.Unlock()
	if item.busy {
		return false
	}
	item.busy = true
	return true
}

func (item *sessionItem) releaseBusy() {
	item.mu.Lock()
	item.busy = false
	item.mu.Unlock()
}

func (item *sessionItem) pushEvent(message string) {
	item.mu.Lock()
	item.events.push(message)
	item.mu.Unlock()
}

func (item *sessionItem) commandCatalog() []map[string]any {
	item.mu.Lock()
	defer item.mu.Unlock()
	if len(item.commands) == 0 {
		return []map[string]any{}
	}
	return item.commands
}

func (item *sessionItem) markReferenced() {
	item.mu.Lock()
	item.unreferencedAt = time.Time{}
	item.mu.Unlock()
}

func (item *sessionItem) addChange(change *sessionChange) {
	item.mu.Lock()
	item.changes[change] = true
	item.mu.Unlock()
}

func (item *sessionItem) removeChange(change *sessionChange) {
	item.mu.Lock()
	delete(item.changes, change)
	item.mu.Unlock()
}

// addStream registers one live subscription as a reference on the session, so
// the lease collector never stops a Pi process a Hub is still watching.
func (item *sessionItem) addStream(stream *subscription) {
	item.mu.Lock()
	if item.streams == nil {
		item.streams = map[*subscription]bool{}
	}
	item.streams[stream] = true
	item.unreferencedAt = time.Time{}
	item.mu.Unlock()
}

func (item *sessionItem) dropStream(stream *subscription) {
	item.mu.Lock()
	delete(item.streams, stream)
	item.mu.Unlock()
}

// handleWorkerEvent fans one worker event out to the session's chat
// subscribers and keeps the bounded diagnostics window.
func (item *sessionItem) handleWorkerEvent(event WorkerEvent) {
	var message string
	switch event.Type {
	case "extension_error":
		message = event.Error
	case "extension_ui_request":
		if event.Method == "notify" {
			message = event.Message
		}
	}
	item.mu.Lock()
	if message != "" {
		item.events.push(message)
	}
	listeners := make([]*sessionChange, 0, len(item.changes))
	for change := range item.changes {
		listeners = append(listeners, change)
	}
	item.mu.Unlock()
	if message == "" && event.Type != "session_changed" && event.Type != "ui_changed" {
		return
	}
	for _, change := range listeners {
		if event.Type == "ui_changed" {
			change.listener(map[string]any{"type": "ui", "ui": json.RawMessage(event.UI)})
			continue
		}
		change.listener(map[string]any{"type": "changed"})
	}
}

// takeReference records one browser lease on a temporary session.
func (item *sessionItem) takeReference(scope, reference string, lease time.Duration) *ErrorBody {
	item.mu.Lock()
	if item.references == nil {
		item.references = map[string]map[string]int64{}
	}
	leases := item.references[scope]
	if leases == nil {
		leases = map[string]int64{}
		item.references[scope] = leases
	}
	if _, held := leases[reference]; !held && len(leases) >= maxReferencesPerSession {
		item.mu.Unlock()
		return &ErrorBody{Code: CodeUnavailable, Message: "Too many references"}
	}
	created := false
	if _, held := leases[reference]; !held {
		created = true
	}
	leases[reference] = time.Now().Add(lease).UnixMilli()
	item.unreferencedAt = time.Time{}
	item.mu.Unlock()
	if created {
		item.ops.scheduleCollect(item, lease)
	}
	return nil
}

// releaseReference drops one lease; an unacknowledged release is recovered by
// expiry, which is why prune() reaps expired leases before counting.
func (item *sessionItem) releaseReference(scope, reference string) {
	item.mu.Lock()
	leases := item.references[scope]
	if leases != nil {
		delete(leases, reference)
		if len(leases) == 0 {
			delete(item.references, scope)
		}
	}
	last := len(item.references) == 0
	if last {
		item.unreferencedAt = time.Now()
	}
	item.mu.Unlock()
	if last {
		item.ops.scheduleCollect(item, item.ops.graceMs)
	}
}

// releaseScope drops every lease one Hub connection held.
func (item *sessionItem) releaseScope(scope string) bool {
	item.mu.Lock()
	_, held := item.references[scope]
	delete(item.references, scope)
	item.mu.Unlock()
	// The reference bookkeeping (unreferencedAt, collection) belongs to prune
	// alone: a scope that held no lease must not mark the session unreferenced
	// while streams still hold it.
	return held
}

// prune reaps expired leases and returns the live reference count.
func (item *sessionItem) prune() int {
	item.mu.Lock()
	defer item.mu.Unlock()
	return item.pruneLocked()
}

func (item *sessionItem) pruneLocked() int {
	o := item.ops
	now := time.Now().UnixMilli()
	var lastExpiry int64
	for scope, leases := range item.references {
		for reference, expiry := range leases {
			if expiry <= now {
				delete(leases, reference)
				if expiry > lastExpiry {
					lastExpiry = expiry
				}
			}
		}
		if len(leases) == 0 {
			delete(item.references, scope)
		}
	}
	references := len(item.references) + len(item.streams)
	if references == 0 && item.unreferencedAt.IsZero() {
		if lastExpiry > 0 {
			item.unreferencedAt = time.UnixMilli(lastExpiry)
		} else {
			item.unreferencedAt = time.Now()
		}
		o.scheduleCollectLocked(item, o.graceMs)
	}
	return references
}

func (item *sessionItem) cancelCollect() {
	item.mu.Lock()
	item.cancelCollectLocked()
	item.mu.Unlock()
}

func (item *sessionItem) cancelCollectLocked() {
	if item.collectTimer != nil {
		item.collectTimer.Stop()
		item.collectTimer = nil
	}
}

// stringList bounds one Pi queue projection to texts only.
func stringList(values []any, limit, textLimit int) []string {
	texts := make([]string, 0, len(values))
	for _, value := range values {
		text, ok := value.(string)
		if !ok {
			continue
		}
		texts = append(texts, truncate(text, textLimit))
		if len(texts) >= limit {
			break
		}
	}
	return texts
}

func intOr(value any, fallback int) int {
	number, ok := value.(float64)
	if !ok || number != float64(int(number)) {
		return fallback
	}
	return int(number)
}

func trimSpace(value string) string {
	start, end := 0, len(value)
	for start < end && (value[start] == ' ' || value[start] == '\t' || value[start] == '\n' || value[start] == '\r') {
		start++
	}
	for end > start && (value[end-1] == ' ' || value[end-1] == '\t' || value[end-1] == '\n' || value[end-1] == '\r') {
		end--
	}
	return value[start:end]
}

func fileExists(path string) bool {
	info, err := os.Stat(filepath.Clean(path))
	return err == nil && info.Mode().IsRegular()
}

func mkdirAll(path string) error {
	return os.MkdirAll(path, 0o755)
}
