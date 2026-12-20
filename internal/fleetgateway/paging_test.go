package fleetgateway

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// These fixtures mirror hub-fleet-gateway/test/pi-state.test.js, which pinned
// the paging contract before the Go rewrite: `before` cursors walk a long
// transcript without dropping, repeating, or stranding content, and a cursor
// invalidated by a rebuilt transcript is reported as an invalid cursor rather
// than silently paging from the wrong position.

// longTranscript is the JS fixture of the same shape: alternating user and
// assistant messages of `size` characters each.
func longTranscript(count, size int) []map[string]any {
	messages := make([]map[string]any, 0, count)
	for index := 0; index < count; index++ {
		role := "user"
		if index%2 == 1 {
			role = "assistant"
		}
		messages = append(messages, map[string]any{
			"role":       role,
			"timestamp":  float64(1000 + index),
			"stopReason": "stop",
			"content":    fmt.Sprintf("m%d ", index) + strings.Repeat("x", size),
		})
	}
	return messages
}

// TestBeforeCursorsWalkALongTranscript replays the JS paging walk: every
// message appears, and the slices of one message join at exact seams and cover
// its text once.
func TestBeforeCursorsWalkALongTranscript(t *testing.T) {
	messages := longTranscript(200, 10*1024)
	type slice struct {
		id, start, end int
		text           string
	}
	var collected []slice
	pages := 0
	before := ""
	for {
		page, err := messagePage(messages, before, 0)
		if err != nil {
			t.Fatalf("page %d: %v", pages, err)
		}
		pages++
		if pages > 100 {
			t.Fatal("paging did not terminate")
		}
		for _, row := range page.Messages {
			id, _ := strconv.Atoi(row["id"].(string))
			collected = append(collected, slice{
				id: id, start: row["start"].(int), end: row["end"].(int), text: row["text"].(string),
			})
		}
		cursor, _ := page.Before.(string)
		if cursor == "" {
			break
		}
		before = cursor
	}
	if pages < 2 {
		t.Fatalf("a 2 MiB transcript fit in %d page(s); the fixture must page", pages)
	}
	seen := map[int]bool{}
	for _, entry := range collected {
		seen[entry.id] = true
	}
	if len(seen) != len(messages) {
		t.Fatalf("%d distinct messages paged, want %d", len(seen), len(messages))
	}
	for index, source := range messages {
		content, _ := source["content"].(string)
		var parts []slice
		for _, entry := range collected {
			if entry.id == index {
				parts = append(parts, entry)
			}
		}
		sort.Slice(parts, func(i, j int) bool { return parts[i].start < parts[j].start })
		if len(parts) == 0 || parts[0].start != 0 {
			t.Fatalf("message %d does not start at its beginning: %+v", index, parts)
		}
		for position, part := range parts {
			if position > 0 && part.start != parts[position-1].end {
				t.Fatalf("message %d slice %d does not join the previous seam", index, position)
			}
			if len(part.text) == 0 {
				t.Fatalf("message %d slice %d is empty", index, position)
			}
			if want := content[part.start:part.end]; want != part.text {
				t.Fatalf("message %d slice %d carries the wrong text", index, position)
			}
		}
		if parts[len(parts)-1].end != utf16Len(content) {
			t.Fatalf("message %d never reaches its end", index)
		}
	}
}

// TestBeforeCursorIntoARebuiltTranscriptIsInvalid replays the compaction case:
// Pi rebuilt the transcript under a scrolled reader, so the deep cursor
// addresses a position that no longer exists.
func TestBeforeCursorIntoARebuiltTranscriptIsInvalid(t *testing.T) {
	messages := longTranscript(200, 10*1024)
	head, err := messagePage(messages, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	cursor, _ := head.Before.(string)
	if cursor == "" {
		t.Fatal("a long transcript must page")
	}
	rebuilt := []map[string]any{{
		"role": "assistant", "timestamp": float64(5000), "stopReason": "stop",
		"content": "Compacted summary " + strings.Repeat("s", 4096),
	}}
	rebuilt = append(rebuilt, longTranscript(10, 1024)...)
	if _, err := messagePage(rebuilt, cursor, 0); err == nil {
		t.Fatal("a cursor into a rebuilt transcript must be rejected")
	}
	fresh, err := messagePage(rebuilt, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if fresh.Before != nil {
		t.Fatalf("the compacted transcript must fit one page, before = %v", fresh.Before)
	}
}

// TestBeforeCursorBeyondMessageTextIsInvalid covers the offset half of the
// cursor: an address past the end of the message it names is not a page, and a
// malformed token is not a cursor either.
func TestBeforeCursorBeyondMessageTextIsInvalid(t *testing.T) {
	messages := longTranscript(4, 2048)
	first, _ := messages[0]["content"].(string)
	cursor := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("0:%d", utf16Len(first)+1)))
	if _, err := messagePage(messages, cursor, 0); err == nil {
		t.Fatal("a slice offset past the message text must be invalid")
	}
	for _, token := range []string{"!!!", "not-base64-url!", base64.RawURLEncoding.EncodeToString([]byte("0:0:0")),
		base64.RawURLEncoding.EncodeToString([]byte("01:5")), base64.RawURLEncoding.EncodeToString([]byte("-1:5")),
		strings.Repeat("a", 65)} {
		if _, err := messagePage(messages, token, 0); err == nil {
			t.Errorf("cursor token %q must be invalid", token)
		}
	}
	// The cursor the paging walk itself publishes always round-trips.
	page, err := messagePage(messages, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if page.Before == nil {
		t.Skip("fixture fits one page")
	}
	if _, err := messagePage(messages, page.Before.(string), 0); err != nil {
		t.Fatalf("the published cursor must be re-readable: %v", err)
	}
}

// TestMessagePageProjectionMatchesFixture pins the projection the browser
// renders: which fields survive, how thinking and tool calls are bounded, how
// an error message is appended and cleaned, and how e2eMs is derived. The
// fixture is the wire shape the Node worker reported.
func TestMessagePageProjectionMatchesFixture(t *testing.T) {
	contents, err := os.ReadFile(filepath.Join("testdata", "paging-messages.json"))
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Messages []map[string]any `json:"messages"`
		Rows     []map[string]any `json:"rows"`
	}
	if err := json.Unmarshal(contents, &fixture); err != nil {
		t.Fatal(err)
	}
	page, err := messagePage(fixture.Messages, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != len(fixture.Rows) {
		t.Fatalf("paged %d messages, fixture describes %d", len(page.Messages), len(fixture.Rows))
	}
	for index, want := range fixture.Rows {
		got := page.Messages[index]
		if got["start"] != 0 || got["end"] == 0 {
			t.Errorf("row %d page bounds = %v..%v, want a full first page", index, got["start"], got["end"])
		}
		if got["id"] != strconv.Itoa(index+1) {
			// The fixture's first message is a system line: filtered out of the
			// visible transcript, but its source index still names the rows.
			t.Errorf("row %d id = %v, want %d", index, got["id"], index+1)
		}
		for key, expected := range want {
			if jsonKey(got[key]) != jsonKey(expected) {
				t.Errorf("row %d %s = %s, want the Node gateway's projection %s", index, key, jsonKey(got[key]), jsonKey(expected))
			}
		}
		for _, key := range []string{"role", "isError", "text", "start", "end", "id"} {
			if _, ok := got[key]; !ok {
				t.Errorf("row %d has no %s", index, key)
			}
		}
	}
	// A diagnostic token in an assistant error never reaches the page.
	joined, _ := json.Marshal(page.Messages)
	if strings.Contains(string(joined), "sk-secretvalue123456") {
		t.Error("an API key in a Pi error message must be redacted")
	}
}

// TestTightBudgetDropsThinkingBeforeText proves the degradation order: when the
// envelope leaves too little room for both, thinking and tool calls give way and
// the visible text keeps its page.
func TestTightBudgetDropsThinkingBeforeText(t *testing.T) {
	messages := []map[string]any{{
		"role": "assistant", "timestamp": float64(1000), "stopReason": "stop",
		"content": []any{
			map[string]any{"type": "thinking", "thinking": strings.Repeat("t", 4000)},
			map[string]any{"type": "toolCall", "id": "call-1", "name": "bash"},
			map[string]any{"type": "text", "text": strings.Repeat("v", 3000)},
		},
	}}
	// Metadata eats almost the whole head-page budget; the floor keeps text.
	page, err := messagePage(messages, "", latestPageBytes-1500)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Messages) != 1 {
		t.Fatalf("rows = %d, want the single message to still page", len(page.Messages))
	}
	row := page.Messages[0]
	if _, kept := row["thinking"]; kept {
		t.Error("thinking must degrade before visible text")
	}
	if _, kept := row["toolCalls"]; kept {
		t.Error("tool calls must degrade before visible text")
	}
	if len(row["text"].(string)) == 0 {
		t.Error("the visible text must still page")
	}
	// With room, both survive and thinking is bounded to its own budget.
	roomy, err := messagePage([]map[string]any{{
		"role": "assistant", "timestamp": float64(1), "stopReason": "stop",
		"content": []any{
			map[string]any{"type": "thinking", "thinking": strings.Repeat("t", 20000)},
			map[string]any{"type": "toolCall", "id": "call-1", "name": "bash"},
			map[string]any{"type": "text", "text": "ok"},
		},
	}}, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	head := roomy.Messages[0]
	if len(head["thinking"].(string)) != thinkingBudget {
		t.Fatalf("thinking = %d code units, want the %d budget", len(head["thinking"].(string)), thinkingBudget)
	}
	if calls, ok := head["toolCalls"].([]map[string]any); !ok || len(calls) != 1 {
		t.Fatalf("toolCalls = %v", head["toolCalls"])
	}
}

// TestSurrogatePairIsNeverSplit pins the UTF-16 slicing rule: a page boundary
// inside an astral character would strand a lone surrogate in the browser.
func TestSurrogatePairIsNeverSplit(t *testing.T) {
	text := strings.Repeat("a", 100) + "😀" + strings.Repeat("b", 100)
	messages := []map[string]any{{
		"role": "user", "timestamp": float64(1), "content": text,
	}}
	// The emoji straddles code units 100..101; page so the cut lands there.
	for offset := 99; offset <= 102; offset++ {
		cursor := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf("0:%d", offset)))
		page, err := messagePage(messages, cursor, 0)
		if err != nil {
			t.Fatalf("offset %d: %v", offset, err)
		}
		for _, row := range page.Messages {
			body, _ := row["text"].(string)
			if !utf8Valid(body) {
				t.Fatalf("offset %d produced a split surrogate: %q", offset, body)
			}
		}
	}
}

// jsonKey renders one projected value for comparison, so a Go value and the
// Node gateway's JSON answer are compared in their wire form.
func jsonKey(value any) string {
	if value == nil {
		return "<missing>"
	}
	encoded, err := json.Marshal(value)
	if err != nil {
		return fmt.Sprintf("%#v", value)
	}
	return string(encoded)
}

func utf8Valid(value string) bool {
	units := utf16Units(value)
	for index := 0; index < len(units); index++ {
		switch {
		case units[index] >= 0xD800 && units[index] <= 0xDBFF:
			if index+1 >= len(units) || units[index+1] < 0xDC00 || units[index+1] > 0xDFFF {
				return false
			}
			index++
		case units[index] >= 0xDC00 && units[index] <= 0xDFFF:
			return false
		}
	}
	return true
}
