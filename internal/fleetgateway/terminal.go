// The terminal byte stream the gateway replays to TUI subscribers, a byte-exact
// port of the Node gateway's appendTerminal/readTerminal/waitTerminal rules
// (spec 61: browsers recover with the protocol's cursors and replay markers,
// never byte equality against the raw child stream).
//
// Rules pinned here: output appends in chunks of at most 8192 code points with
// a monotonically increasing cursor; the ring retains roughly the last MiB but
// never evicts the stream prefix within terminalPinnedBytes (the worker's
// mode-setting sequences); a read behind the evicted window (or ahead of the
// stream) reports `reset`; a page holds at most 64 KiB; `exited` rides only on
// the page that caught up with the stream after the child exited.

package fleetgateway

import (
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// terminalChunkRunes bounds one stored chunk, as the Node gateway did
	// (`data.match(/[\s\S]{1,8192}/gu)`).
	terminalChunkRunes = 8192
	// terminalRingBytes is the retained terminal history budget.
	terminalRingBytes = 1024 * 1024
	// terminalPinnedBytes is the stream prefix trimming may never evict. A
	// worker's first output carries the mode-setting sequences (alternate
	// screen, mouse tracking, bracketed paste, kitty keyboard) every TUI
	// subscriber needs; a long-lived worker easily paints past the MiB budget,
	// and a pane that opens afterwards must still replay them or its xterm
	// never enters the live viewport and wheel input scrolls dead painted
	// frames instead of reaching the TUI.
	terminalPinnedBytes = 16 * 1024
	// terminalPageBytes bounds one readTerminal page.
	terminalPageBytes = 64 * 1024
)

// TerminalPage is one readTerminal result.
type TerminalPage struct {
	Reset  bool   `json:"reset"`
	Data   string `json:"data"`
	Cursor int    `json:"cursor"`
	Exited bool   `json:"exited,omitempty"`
}

type terminalChunk struct {
	cursor int
	data   string
	bytes  int
}

// TerminalRing is the per-worker terminal byte stream: the Go-owned PTY pump
// appends, subscribers read and wait. Safe for concurrent use.
type TerminalRing struct {
	mu     sync.Mutex
	key    string
	ready  chan struct{}
	chunks []terminalChunk
	bytes  int
	cursor int
	exited bool
	// The stream's first terminalPinnedBytes, retained across trimming: a
	// worker's first output carries the mode-setting sequences every TUI
	// subscriber needs. Trimmed windows replay it ahead of the surviving
	// chunks so a pane that opens late still boots xterm into the live
	// viewport with mouse tracking on.
	pinned string
}

// NewTerminalRing starts an empty stream with a fresh stream key.
func NewTerminalRing() *TerminalRing {
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		panic(err) // A failed CSPRNG breaks every credential the gateway mints.
	}
	ready := make(chan struct{})
	return &TerminalRing{key: hex.EncodeToString(random[:]), ready: ready}
}

// signal wakes every waiting reader (broadcast, like the Node waiter set).
func (t *TerminalRing) signal() {
	t.mu.Lock()
	close(t.ready)
	t.ready = make(chan struct{})
	t.mu.Unlock()
}

func (t *TerminalRing) waitChannel() chan struct{} {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.ready
}

// MarkExited records that the child process exited.
func (t *TerminalRing) MarkExited() {
	t.mu.Lock()
	t.exited = true
	t.mu.Unlock()
	t.signal()
}

// Append records PTY output in chunks of at most 8192 code points.
func (t *TerminalRing) Append(data string) {
	if data == "" {
		return
	}
	t.mu.Lock()
	if len(t.pinned) < terminalPinnedBytes {
		take := terminalPinnedBytes - len(t.pinned)
		if take > len(data) {
			take = len(data)
		}
		t.pinned += data[:take]
	}
	t.mu.Unlock()
	start, runes := 0, 0
	for index, r := range data {
		runes++
		if runes%terminalChunkRunes != 0 {
			continue
		}
		end := index + utf8.RuneLen(r)
		t.appendChunk(data[start:end])
		start = end
	}
	if start < len(data) {
		t.appendChunk(data[start:])
	}
	t.mu.Lock()
	for t.bytes > terminalRingBytes && len(t.chunks) > 1 {
		t.bytes -= t.chunks[0].bytes
		t.chunks = t.chunks[1:]
	}
	t.mu.Unlock()
	t.signal()
}

func (t *TerminalRing) appendChunk(part string) {
	t.mu.Lock()
	t.cursor++
	t.chunks = append(t.chunks, terminalChunk{cursor: t.cursor, data: part, bytes: len(part)})
	t.bytes += len(part)
	t.mu.Unlock()
}

// Bytes is the retained terminal history, bounded by the ring budget.
func (t *TerminalRing) Bytes() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.bytes
}

// Cursor is the newest stream cursor.
func (t *TerminalRing) Cursor() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.cursor
}

// Exited reports whether the worker process has exited.
func (t *TerminalRing) Exited() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.exited
}

// StreamKey identifies this terminal stream instance: subscribers that resume
// on a different key replay from the beginning and receive a reset.
func (t *TerminalRing) StreamKey() string { return t.key }

// Read returns the page after cursor.
func (t *TerminalRing) Read(cursor int) TerminalPage {
	t.mu.Lock()
	defer t.mu.Unlock()
	earliest := t.cursor + 1
	if len(t.chunks) > 0 {
		earliest = t.chunks[0].cursor
	}
	reset := cursor < earliest-1 || cursor > t.cursor
	threshold := cursor
	if reset {
		threshold = earliest - 1
	}
	var selected []terminalChunk
	bytes := 0
	for _, chunk := range t.chunks {
		if chunk.cursor <= threshold {
			continue
		}
		if bytes+chunk.bytes > terminalPageBytes && len(selected) > 0 {
			break
		}
		selected = append(selected, chunk)
		bytes += chunk.bytes
	}
	next := t.cursor
	if len(selected) > 0 {
		next = selected[len(selected)-1].cursor
	}
	data := make([]byte, 0, bytes+len(t.pinned))
	if reset && len(t.pinned) > 0 {
		data = append(data, t.pinned...)
	}
	for _, chunk := range selected {
		data = append(data, chunk.data...)
	}
	return TerminalPage{
		Reset:  reset,
		Data:   string(data),
		Cursor: next,
		Exited: t.exited && next == t.cursor,
	}
}

// WaitRead returns a page, waiting up to waitMs for new output while the
// stream is quiet and the child still runs.
func (t *TerminalRing) WaitRead(cursor, waitMs int) TerminalPage {
	page := t.Read(cursor)
	if page.Data != "" || page.Reset || page.Exited || t.Exited() || waitMs <= 0 {
		return page
	}
	deadline := time.NewTimer(time.Duration(waitMs) * time.Millisecond)
	defer deadline.Stop()
	for {
		select {
		case <-t.waitChannel():
		case <-deadline.C:
			return t.Read(cursor)
		}
		page = t.Read(cursor)
		if page.Data != "" || page.Reset || page.Exited || t.Exited() {
			return page
		}
	}
}
