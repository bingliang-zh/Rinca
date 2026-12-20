package fleetgateway

import (
	"encoding/base64"
	"testing"
)

func TestWindowPagingKeepsAbsoluteCursorAndTiming(t *testing.T) {
	seed := float64(1000)
	page, err := windowPage(transcriptWindow{
		StartIndex: 10, PrevUserTimestamp: &seed,
		Messages: []map[string]any{{"role": "assistant", "stopReason": "stop", "content": "new", "timestamp": float64(1100), "durationMs": float64(25)}},
	}, "", 0)
	if err != nil || len(page.Messages) != 1 {
		t.Fatalf("page: %+v, %v", page, err)
	}
	row := page.Messages[0]
	if row["id"] != "10" || row["timestamp"] != int64(1100) || row["endTime"] != float64(1125) || row["e2eMs"] != int64(125) {
		t.Fatalf("projection lost index or timing: %+v", row)
	}
	cursor, ok := page.Before.(string)
	if !ok || cursor != base64.RawURLEncoding.EncodeToString([]byte("9:0")) {
		t.Fatalf("cursor: %v", page.Before)
	}
	older, err := windowPage(transcriptWindow{StartIndex: 8, Messages: []map[string]any{
		{"role": "user", "content": "older"}, {"role": "internal", "content": "hidden"},
	}}, cursor, 0)
	if err != nil || len(older.Messages) != 1 || older.Messages[0]["id"] != "8" || older.Messages[0]["text"] != "older" {
		t.Fatalf("older: %+v, %v", older, err)
	}
}
