// Session transcript paging, a byte-exact port of the Node gateway's
// messagePage (spec 62: the latest snapshot pages at an ~126 KiB budget, an
// opaque `before` cursor pages older content at 700 KiB, and every page stays
// under the 1 MiB transport limit even for one oversized message).
//
// Cursors are base64url `index:end` addresses into the visible transcript. A
// cursor that addresses content the session rebuilt away is rejected as an
// invalid cursor rather than silently paging from the wrong position, and the
// walk never drops, repeats, or splits a message mid-surrogate.

package fleetgateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf16"
)

const (
	// latestPageBytes is the head-page text budget; the envelope and session
	// metadata get the rest of the 1 MiB transport limit.
	latestPageBytes = 126 * 1024
	// olderPageBytes is the budget of one `before` page.
	olderPageBytes = 700 * 1024
	// pageFloor stops paging while less than a floor of the budget remains.
	pageFloor = 1024
	// metadataOverhead is the per-message envelope allowance.
	metadataOverhead = 256
	// thinkingBudget bounds the degraded thinking excerpt.
	thinkingBudget = 4096
	// toolCallLimit bounds the degraded tool-call projection.
	toolCallLimit = 16
)

var cursorPattern = regexp.MustCompile(`^(0|[1-9][0-9]*):(0|[1-9][0-9]*)$`)
var cursorTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// MessagePage is one paged transcript window.
type MessagePage struct {
	Messages []map[string]any `json:"messages"`
	Before   any              `json:"before"` // string cursor, or null
}

// ErrInvalidCursor marks a cursor that no longer addresses this transcript
// (a compaction or tree rewind rebuilt it under the reader).
var ErrInvalidCursor = fmt.Errorf("invalid cursor")

// jsonBytes measures a value the way the Node gateway measured it:
// JSON.stringify byte length, without HTML escaping.
func jsonBytes(value any) int {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return 0
	}
	return len(bytes.TrimRight(buffer.Bytes(), "\n"))
}

// messagePage projects and pages the worker's message array.
func messagePage(messages []map[string]any, before string, metadataBytes int) (MessagePage, error) {
	visible := make([]map[string]any, 0, len(messages))
	var userTimestamp *float64
	for index, message := range messages {
		role, _ := message["role"].(string)
		if role == "user" {
			if timestamp, ok := numberField(message, "timestamp"); ok {
				userTimestamp = &timestamp
			} else {
				userTimestamp = nil
			}
		}
		assistant := role == "assistant"
		stopReason, _ := message["stopReason"].(string)
		duration, hasDuration := numberField(message, "durationMs")
		timestamp, hasTimestamp := numberField(message, "timestamp")
		var elapsed *float64
		if assistant && stopReason != "" && stopReason != "toolUse" &&
			userTimestamp != nil && hasTimestamp && hasDuration && duration >= 0 {
			value := timestamp + duration - *userTimestamp
			if !math.IsNaN(value) && !math.IsInf(value, 0) {
				elapsed = &value
			}
		}
		parts := contentParts(message["content"])
		text := messageText(message, parts)
		if reason, _ := message["errorMessage"].(string); stopReason == "error" && reason != "" {
			text += "\n" + CleanDiagnostic(reason)
		}
		var thinking strings.Builder
		for _, part := range parts {
			if text, ok := part["thinking"].(string); ok && partType(part) == "thinking" {
				thinking.WriteString(text)
			}
		}
		entries := map[string]any{
			"index":   index,
			"role":    role,
			"isError": stopReason == "error" || truthy(message["isError"]),
			"text":    "",
		}
		full := text
		if role == "toolResult" {
			full = tail(text, thinkingBudget)
		}
		if excerpt := tail(thinking.String(), thinkingBudget); excerpt != "" {
			entries["thinking"] = excerpt
		}
		toolCalls := make([]map[string]any, 0, toolCallLimit)
		for _, part := range parts {
			if partType(part) != "toolCall" || len(toolCalls) >= toolCallLimit {
				continue
			}
			toolCalls = append(toolCalls, map[string]any{
				"id":   truncate(stringField(part, "id"), 256),
				"name": truncate(stringField(part, "name"), 128),
				"args": map[string]any{},
			})
		}
		if len(toolCalls) > 0 {
			entries["toolCalls"] = toolCalls
		}
		if images, ok := message["images"].([]any); ok && len(images) > 0 {
			entries["images"] = images
		}
		if assistant {
			if model := stringField(message, "model"); model != "" {
				entries["model"] = truncate(model, 256)
			}
			if level := stringField(message, "thinkingLevel"); level != "" {
				entries["thinkingLevel"] = truncate(level, 32)
			}
		}
		if elapsed != nil && *elapsed >= 0 && *elapsed == math.Trunc(*elapsed) && math.Abs(*elapsed) <= 9007199254740991 {
			entries["e2eMs"] = int64(*elapsed)
		}
		if toolCallID := stringField(message, "toolCallId"); toolCallID != "" {
			entries["toolCallId"] = truncate(toolCallID, 256)
		}
		if toolName := stringField(message, "toolName"); toolName != "" {
			entries["toolName"] = truncate(toolName, 128)
		}
		if truthy(message["partial"]) {
			entries["partial"] = true
		}
		entries["text"] = full
		entries["fullText"] = text
		if role == "user" || role == "assistant" || role == "toolResult" {
			visible = append(visible, entries)
		}
	}
	// Drop the bookkeeping key so the metadata byte count matches the wire shape.
	for _, entry := range visible {
		delete(entry, "fullText")
	}

	position := len(visible) - 1
	end := 0
	if position >= 0 {
		end = utf16Len(visible[position]["text"].(string))
	}
	if before != "" {
		if !cursorTokenPattern.MatchString(before) {
			return MessagePage{}, ErrInvalidCursor
		}
		decoded, err := base64.RawURLEncoding.DecodeString(before)
		if err != nil {
			return MessagePage{}, ErrInvalidCursor
		}
		match := cursorPattern.FindStringSubmatch(string(decoded))
		if match == nil {
			return MessagePage{}, ErrInvalidCursor
		}
		wanted, _ := strconv.Atoi(match[1])
		offset, _ := strconv.Atoi(match[2])
		found := -1
		for index, entry := range visible {
			if entry["index"] == wanted {
				found = index
				break
			}
		}
		if found < 0 || offset > utf16Len(visible[found]["text"].(string)) {
			return MessagePage{}, ErrInvalidCursor
		}
		position = found
		end = offset
	}

	remaining := latestPageBytes - metadataBytes
	if before == "" {
		if remaining < pageFloor {
			remaining = pageFloor
		}
	} else {
		remaining = olderPageBytes
	}
	page := make([]map[string]any, 0, 8)
	for position >= 0 && remaining > pageFloor {
		entry := visible[position]
		fullText, _ := entry["text"].(string)
		units := utf16.Encode([]rune(fullText))
		metadata := make(map[string]any, len(entry))
		for key, value := range entry {
			if key != "index" && key != "text" {
				metadata[key] = value
			}
		}
		overhead := jsonBytes(metadata) + metadataOverhead
		if remaining <= overhead+4 && len(page) > 0 {
			break
		}
		if remaining <= overhead+4 {
			// A page that cannot hold both degrades: thinking and tool calls
			// give way to the visible text.
			delete(metadata, "thinking")
			delete(metadata, "toolCalls")
			overhead = jsonBytes(metadata) + metadataOverhead
		}
		low, high := 0, end
		for low < high {
			middle := (low + high) / 2
			candidate := jsonBytes(string(utf16.Decode(units[middle:end])))
			budget := remaining - overhead
			if budget < 0 {
				budget = 0
			}
			if candidate <= budget {
				high = middle
			} else {
				low = middle + 1
			}
		}
		start := low
		if start > 0 && start < len(units) && units[start] >= 0xDC00 && units[start] <= 0xDFFF &&
			units[start-1] >= 0xD800 && units[start-1] <= 0xDBFF {
			// Never split a surrogate pair.
			start++
		}
		text := string(utf16.Decode(units[start:end]))
		row := make(map[string]any, len(metadata)+4)
		for key, value := range metadata {
			row[key] = value
		}
		row["id"] = strconv.Itoa(entry["index"].(int))
		row["text"] = text
		row["start"] = start
		row["end"] = end
		page = append([]map[string]any{row}, page...)
		remaining -= jsonBytes(text) + overhead
		if start > 0 {
			end = start
			break
		}
		position--
		end = 0
		if position >= 0 {
			end = utf16Len(visible[position]["text"].(string))
		}
	}
	var cursor any
	if position >= 0 {
		cursor = base64.RawURLEncoding.EncodeToString(
			[]byte(fmt.Sprintf("%d:%d", visible[position]["index"], end)))
	}
	return MessagePage{Messages: page, Before: cursor}, nil
}

func partType(part map[string]any) string {
	value, _ := part["type"].(string)
	return value
}

func contentParts(content any) []map[string]any {
	values, ok := content.([]any)
	if !ok {
		return nil
	}
	parts := make([]map[string]any, 0, len(values))
	for _, value := range values {
		if part, ok := value.(map[string]any); ok {
			parts = append(parts, part)
		}
	}
	return parts
}

// messageText joins the visible text of one message the way the gateway
// renders it: a plain string content verbatim, otherwise the text parts.
func messageText(message map[string]any, parts []map[string]any) string {
	if content, ok := message["content"].(string); ok {
		return content
	}
	var builder strings.Builder
	for _, part := range parts {
		if partType(part) != "text" {
			continue
		}
		builder.WriteString(stringField(part, "text"))
	}
	return builder.String()
}

func stringField(values map[string]any, key string) string {
	if value, ok := values[key].(string); ok {
		return value
	}
	switch value := values[key].(type) {
	case float64:
		return strconv.FormatFloat(value, 'f', -1, 64)
	case int:
		return strconv.Itoa(value)
	}
	return ""
}

func numberField(values map[string]any, key string) (float64, bool) {
	switch value := values[key].(type) {
	case float64:
		if !math.IsNaN(value) && !math.IsInf(value, 0) {
			return value, true
		}
	case int64:
		return float64(value), true
	case int:
		return float64(value), true
	}
	return 0, false
}

func truthy(value any) bool {
	switch typed := value.(type) {
	case bool:
		return typed
	case string:
		return typed != ""
	case float64:
		return typed != 0
	case nil:
		return false
	}
	return true
}

func truncate(value string, limit int) string {
	units := utf16.Encode([]rune(value))
	if len(units) <= limit {
		return value
	}
	return string(utf16.Decode(units[:limit]))
}

func tail(value string, limit int) string {
	units := utf16.Encode([]rune(value))
	if len(units) <= limit {
		return value
	}
	return string(utf16.Decode(units[len(units)-limit:]))
}

func utf16Len(value string) int {
	return len(utf16.Encode([]rune(value)))
}

// utf16Units is the code-unit view messagePage slices in: JavaScript string
// indices count UTF-16 units, not bytes or runes.
func utf16Units(value string) []uint16 {
	return utf16.Encode([]rune(value))
}
