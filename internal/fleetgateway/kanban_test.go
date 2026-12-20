package fleetgateway

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestKanbanRPCPersistsJudgmentAndRejectsInvalidNeighbor(t *testing.T) {
	catalog := newStaticCatalog(t, 3)
	path := filepath.Join(t.TempDir(), "kanban.db")
	options := OpsOptions{Catalog: catalog, KanbanDBPath: path}
	h := newOpsHarness(t, options)
	move := func(id, column string) map[string]any { return map[string]any{"session": id, "column": column} }
	h.ok("hub", "move", "kanban.move", move("session-00", "done"))
	invalid := move("session-01", "done")
	invalid["before"] = "missing"
	if code := h.failed("hub", "invalid", "kanban.move", invalid); code != CodeInvalidRequest {
		t.Fatalf("invalid neighbor returned %s", code)
	}
	h.ok("hub", "reorder", "kanban.order", map[string]any{"column": "todo", "ids": []string{"session-01", "session-02"}})
	if code := h.failed("hub", "stale order", "kanban.order", map[string]any{"column": "todo", "ids": []string{"session-02"}}); code != CodeInvalidRequest {
		t.Fatalf("stale order returned %s", code)
	}
	// A fresh gateway reads both judgments and positions from the same SQLite DB.
	h = newOpsHarness(t, options)
	list := func() map[string]map[string]any {
		page := h.ok("hub", "list", "sessions.list", nil)
		result := map[string]map[string]any{}
		for _, value := range page["sessions"].([]any) {
			entry := value.(map[string]any)
			result[entry["id"].(string)] = entry
		}
		return result
	}
	board := list()
	if board["session-00"]["status"] != "done" || board["session-01"]["status"] != "todo" || board["session-01"]["position"] != float64(0) || board["session-02"]["position"] != float64(1) {
		t.Fatalf("unexpected persisted board: %v", board)
	}
	for _, session := range catalog.sessions {
		if session.ID == "session-00" {
			if err := os.WriteFile(session.Path, []byte("changed fingerprint"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if status := list()["session-00"]["status"]; status != "todo" {
		t.Fatalf("stale judgment survived transcript change: %v", status)
	}
}

func TestKanbanCannotMoveRunningSession(t *testing.T) {
	agentDir := t.TempDir()
	catalog := newStaticCatalog(t, 1)
	catalog.dir = filepath.Join(agentDir, "sessions")
	leases := filepath.Join(agentDir, ".fleet-kanban-live")
	if err := os.MkdirAll(leases, 0o700); err != nil {
		t.Fatal(err)
	}
	body := fmt.Sprintf(`{"id":"session-00","expiresAt":%d}`, time.Now().Add(time.Minute).UnixMilli())
	if err := os.WriteFile(filepath.Join(leases, "session.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	h := newOpsHarness(t, OpsOptions{Catalog: catalog, KanbanDBPath: filepath.Join(agentDir, "kanban.db")})
	if code := h.failed("hub", "running", "kanban.move", map[string]any{"session": "session-00", "column": "done"}); code != CodeConflict {
		t.Fatalf("move of running session returned %s", code)
	}
	result := h.ok("hub", "list", "sessions.list", nil)["sessions"].([]any)
	if result[0].(map[string]any)["status"] != "running" {
		t.Fatalf("unexpected board: %v", result)
	}
}
