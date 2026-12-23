package fleetgateway

import (
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// TestTerminalRingChunksAndCursor pins the append rule the browser paging
// contract depends on: output is stored in runs of at most 8192 code points and
// the cursor advances monotonically, never by byte count.
func TestTerminalRingChunksAndCursor(t *testing.T) {
	ring := NewTerminalRing()
	ring.Append(strings.Repeat("a", 20000))
	if got := ring.Cursor(); got != 3 {
		t.Fatalf("cursor = %d, want three 8192-rune chunks", got)
	}
	// Multi-byte runes are counted as code points, not bytes.
	ring2 := NewTerminalRing()
	ring2.Append(strings.Repeat("漢", 8192))
	if got := ring2.Cursor(); got != 1 {
		t.Fatalf("cursor = %d, want one 8192-code-point chunk", got)
	}
	if page := ring2.Read(0); page.Cursor != 1 || utf8.RuneCountInString(page.Data) != 8192 {
		t.Fatalf("read = %+v", page)
	}
	if page := ring.Read(0); page.Cursor != 3 || len(page.Data) != 20000 {
		t.Fatalf("read = %+v", page)
	}
	if page := ring.Read(2); page.Cursor != 3 || page.Data != strings.Repeat("a", 20000-2*8192) {
		t.Fatalf("resume read = %d bytes at cursor %d", len(page.Data), page.Cursor)
	}
	if page := ring.Read(3); page.Data != "" || page.Cursor != 3 {
		t.Fatalf("caught-up read = %+v", page)
	}
}

// TestTerminalRingEvictionForcesReset proves the MiB retention budget: once the
// reader's cursor has fallen behind the retained window the stream reports a
// reset from the oldest retained byte rather than silently returning a gap.
func TestTerminalRingEvictionForcesReset(t *testing.T) {
	ring := NewTerminalRing()
	chunk := strings.Repeat("x", 100*1024)
	for i := 0; i < 20; i++ {
		ring.Append(chunk)
	}
	retained := ring.Bytes()
	if retained > terminalRingBytes+terminalPinnedBytes || retained >= 20*len(chunk) {
		t.Fatalf("retained %d bytes, want the ring trimmed to its %d-byte budget plus the %d-byte pinned head", retained, terminalRingBytes, terminalPinnedBytes)
	}
	// A reader inside the evicted span between the pinned head and the
	// surviving window is reset rather than silently handed a gap.
	page := ring.Read(10)
	if !page.Reset {
		t.Fatal("a cursor inside the evicted window must report reset")
	}
	// The reset read resumes at the oldest retained byte, not at the reader's
	// stale cursor.
	if page.Cursor <= 2 {
		t.Fatalf("reset read resumed at cursor %d, want the newest retained position", page.Cursor)
	}
	// The pinned prefix survives: a fresh subscriber replaying from zero gets
	// a reset whose data starts with the stream's first bytes (the worker's
	// mode-setting sequences) ahead of the surviving window.
	head := ring.Read(0)
	if !head.Reset || !strings.HasPrefix(head.Data, strings.Repeat("x", terminalChunkRunes)) {
		t.Fatalf("the pinned head must survive trimming: reset=%v head=%q", head.Reset, head.Data[:min(40, len(head.Data))])
	}
	if latest := ring.Read(ring.Cursor() - 1); latest.Reset || latest.Cursor != ring.Cursor() {
		t.Fatalf("a cursor inside the retained window must not reset: %+v", latest)
	}
	// A cursor ahead of the stream (a client from a rebuilt session) also resets.
	if ahead := ring.Read(ring.Cursor() + 5); !ahead.Reset {
		t.Fatalf("a cursor ahead of the stream must reset: %+v", ahead)
	}
}

// TestTerminalPageBudget bounds one page at 64 KiB, the same page size the Hub
// browser consumes.
func TestTerminalPageBudget(t *testing.T) {
	ring := NewTerminalRing()
	for i := 0; i < 8; i++ {
		ring.Append(strings.Repeat("y", 20000))
	}
	page := ring.Read(0)
	if len(page.Data) > terminalPageBytes {
		t.Fatalf("page = %d bytes, want at most %d", len(page.Data), terminalPageBytes)
	}
	if page.Cursor == 0 || page.Cursor == ring.Cursor() {
		t.Fatalf("a budgeted page must stop short of the stream, cursor = %d", page.Cursor)
	}
	// Resuming the returned cursor walks the rest of the stream to its end.
	cursor := page.Cursor
	drained := len(page.Data)
	for pages := 1; pages < 20; pages++ {
		next := ring.Read(cursor)
		drained += len(next.Data)
		if next.Cursor == cursor {
			break
		}
		cursor = next.Cursor
	}
	if cursor != ring.Cursor() || drained != 8*20000 {
		t.Fatalf("resuming budgeted pages reached cursor %d with %d bytes, want %d and %d",
			cursor, drained, ring.Cursor(), 8*20000)
	}
}

// TestTerminalExitedRidesOnlyTheCaughtUpPage pins the rule a TUI client needs
// to show "process exited" only after it has seen everything the child wrote:
// the flag rides only on the page whose cursor reaches the end of the stream.
func TestTerminalExitedRidesOnlyTheCaughtUpPage(t *testing.T) {
	ring := NewTerminalRing()
	for i := 0; i < 8; i++ {
		ring.Append(strings.Repeat("z", 20000))
	}
	ring.MarkExited()
	cursor := 0
	pages := 0
	for {
		page := ring.Read(cursor)
		pages++
		if pages > 20 {
			t.Fatal("draining the stream did not terminate")
		}
		if page.Exited && page.Cursor != ring.Cursor() {
			t.Fatalf("exited reported before the stream end: %+v", page)
		}
		cursor = page.Cursor
		if page.Data == "" {
			if !page.Exited {
				t.Fatalf("a drained stream on an exited child must report exited: %+v", page)
			}
			break
		}
	}
	if pages < 2 {
		t.Fatalf("the stream fit %d page(s); the test needs a budgeted multi-page stream", pages)
	}
}

// TestTerminalWaitReadWakesOnAppend proves a quiet subscriber is woken by new
// output instead of burning its whole wait window.
func TestTerminalWaitReadWakesOnAppend(t *testing.T) {
	ring := NewTerminalRing()
	done := make(chan TerminalPage, 1)
	go func() { done <- ring.WaitRead(0, 5000) }()
	time.Sleep(50 * time.Millisecond)
	ring.Append("wake")
	select {
	case page := <-done:
		if page.Data != "wake" || page.Cursor != ring.Cursor() {
			t.Fatalf("wait read = %+v", page)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("wait read never woke for appended output")
	}

	// An exited child releases a waiting reader with the exited flag.
	waiting := make(chan TerminalPage, 1)
	go func() { waiting <- ring.WaitRead(ring.Cursor(), 5000) }()
	time.Sleep(50 * time.Millisecond)
	ring.MarkExited()
	select {
	case page := <-waiting:
		if !page.Exited {
			t.Fatalf("exit must release a waiting reader: %+v", page)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("wait read never woke for process exit")
	}
}
