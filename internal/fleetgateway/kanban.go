package fleetgateway

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

const kanbanSchema = `CREATE TABLE IF NOT EXISTS kanban_status (
  session_id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK (status IN ('todo','done')),
  fingerprint TEXT NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kanban_position (session_id TEXT PRIMARY KEY, position INTEGER NOT NULL);`

const setKanbanStatus = `INSERT INTO kanban_status (session_id, status, fingerprint, updated_at) VALUES (?,?,?,?)
ON CONFLICT(session_id) DO UPDATE SET status=excluded.status, fingerprint=excluded.fingerprint, updated_at=excluded.updated_at`

func transcriptFingerprint(path string) (string, bool) {
	stat, err := os.Lstat(path)
	if err != nil || !stat.Mode().IsRegular() {
		return "", false
	}
	// Match the Pi agent's Node fs.Stats.mtimeMs representation.
	t := stat.ModTime()
	ms := float64(t.Unix())*1000 + float64(t.Nanosecond())/1e6
	return strconv.FormatFloat(ms, 'f', -1, 64) + ":" + strconv.FormatInt(stat.Size(), 10), true
}

func liveKanbanSessions(sessionsDir string, now int64) map[string]bool {
	active := map[string]bool{}
	dir := filepath.Join(filepath.Dir(sessionsDir), ".fleet-kanban-live")
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		file, err := os.Open(filepath.Join(dir, entry.Name()))
		if err != nil {
			continue
		}
		var lease struct {
			ID        string
			ExpiresAt int64
		}
		err = json.NewDecoder(io.LimitReader(file, 4096)).Decode(&lease)
		file.Close()
		if err == nil && lease.ID != "" && lease.ExpiresAt > now {
			active[lease.ID] = true
		}
	}
	return active
}

type kanbanRow struct {
	status, fingerprint string
	position            int64
	pinned              bool
}

type kanbanBoard map[string]kanbanRow

// Use a single SQLite write transaction for the projection/import and mutation.
// This also serializes against a local classifier writing the same DB.
func (o *Ops) withKanban(sessions []SessionInfo, visit func(*sql.Conn, kanbanBoard) error) error {
	db, err := sql.Open("sqlite", o.options.KanbanDBPath)
	if err != nil {
		return err
	}
	defer db.Close()
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	if _, err = conn.ExecContext(ctx, "PRAGMA busy_timeout=1000"); err != nil {
		return err
	}
	if _, err = conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	defer conn.ExecContext(ctx, "ROLLBACK")
	if _, err = conn.ExecContext(ctx, kanbanSchema); err != nil {
		return err
	}
	sessionsDir := o.options.Catalog.SessionsDir()
	now := time.Now().UnixMilli()
	var empty bool
	if err = conn.QueryRowContext(ctx, "SELECT NOT EXISTS(SELECT 1 FROM kanban_status)").Scan(&empty); err != nil {
		return err
	}
	if empty && sessionsDir != "" {
		if legacy := readKanban(sessionsDir); legacy != nil {
			for _, session := range sessions {
				old := legacy.Sessions[session.ID].Status
				fingerprint, ok := transcriptFingerprint(session.Path)
				if !ok || (old != "completed" && old != "idle") {
					continue
				}
				status := "todo"
				if old == "completed" {
					status = "done"
				}
				if _, err = conn.ExecContext(ctx, setKanbanStatus, session.ID, status, fingerprint, now); err != nil {
					return err
				}
			}
		}
	}
	rows, err := conn.QueryContext(ctx, `SELECT s.session_id, s.status, s.fingerprint, p.position FROM kanban_status s
		LEFT JOIN kanban_position p ON p.session_id=s.session_id
		UNION ALL SELECT p.session_id, '', '', p.position FROM kanban_position p
		WHERE NOT EXISTS (SELECT 1 FROM kanban_status s WHERE s.session_id=p.session_id)`)
	if err != nil {
		return err
	}
	defer rows.Close()
	stored := kanbanBoard{}
	for rows.Next() {
		var id, status, fingerprint string
		var position sql.NullInt64
		if err = rows.Scan(&id, &status, &fingerprint, &position); err != nil {
			return err
		}
		stored[id] = kanbanRow{status, fingerprint, position.Int64, position.Valid}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	active := liveKanbanSessions(sessionsDir, now)
	board := kanbanBoard{}
	for _, session := range sessions {
		row := stored[session.ID]
		fingerprint, _ := transcriptFingerprint(session.Path)
		if row.status == "" || row.fingerprint != fingerprint {
			row.status = "todo"
		}
		if active[session.ID] {
			row.status = "running"
		}
		row.fingerprint = fingerprint
		board[session.ID] = row
	}
	if err = visit(conn, board); err != nil {
		return err
	}
	_, err = conn.ExecContext(ctx, "COMMIT")
	return err
}

func (o *Ops) kanbanProjection(sessions []SessionInfo) (kanbanBoard, error) {
	if o.options.KanbanDBPath == "" {
		return nil, nil
	}
	var result kanbanBoard
	err := o.withKanban(sessions, func(_ *sql.Conn, board kanbanBoard) error {
		result = board
		return nil
	})
	return result, err
}

type kanbanRejected struct{ code, message string }

func (e kanbanRejected) Error() string { return e.message }

func (o *Ops) kanbanMutation(op string, params map[string]any) (any, *ErrorBody) {
	column, _ := params["column"].(string)
	badOrder := kanbanRejected{CodeInvalidRequest, "Order does not cover the column"}
	if column != "todo" && column != "done" {
		return nil, &ErrorBody{Code: CodeInvalidRequest, Message: "Column must be todo or done"}
	}
	unavailable := &ErrorBody{Code: CodeUnavailable, Message: "Kanban unavailable"}
	if o.options.Catalog == nil || o.options.KanbanDBPath == "" {
		return nil, unavailable
	}
	sessions, err := o.options.Catalog.ListAll()
	if err != nil {
		return nil, unavailable
	}
	err = o.withKanban(sessions, func(conn *sql.Conn, board kanbanBoard) error {
		ctx := context.Background()
		members := make([]string, 0)
		seen := map[string]bool{}
		for _, session := range sessions {
			if board[session.ID].status == column && !seen[session.ID] {
				members = append(members, session.ID)
				seen[session.ID] = true
			}
		}
		sort.SliceStable(members, func(i, j int) bool {
			a, b := board[members[i]], board[members[j]]
			if a.pinned != b.pinned {
				return !a.pinned
			}
			return a.pinned && a.position < b.position
		})
		if op == "kanban.order" {
			raw, ok := params["ids"].([]any)
			if !ok || len(raw) != len(members) || len(raw) > 500 {
				return badOrder
			}
			members = members[:0]
			for _, value := range raw {
				id, ok := value.(string)
				if !ok || !seen[id] {
					return badOrder
				}
				delete(seen, id)
				members = append(members, id)
			}
		} else {
			id, ok := paramString(params, "session", 256, true)
			before, validBefore := params["before"].(string)
			if !ok || (params["before"] != nil && (!validBefore || !seen[before] || before == id)) {
				return kanbanRejected{CodeInvalidRequest, "Invalid session or neighbor"}
			}
			row, exists := board[id]
			if !exists || row.fingerprint == "" {
				return kanbanRejected{CodeNotFound, "Session not found"}
			}
			if row.status == "running" {
				return kanbanRejected{CodeConflict, "Running sessions cannot be moved"}
			}
			order := make([]string, 0, len(members)+1)
			for _, member := range members {
				if member == id {
					continue
				}
				if member == before {
					order = append(order, id)
				}
				order = append(order, member)
			}
			if params["before"] == nil {
				order = append(order, id)
			}
			members = order
			if _, err := conn.ExecContext(ctx, setKanbanStatus, id, column, row.fingerprint, time.Now().UnixMilli()); err != nil {
				return err
			}
		}
		stmt, err := conn.PrepareContext(ctx, `INSERT INTO kanban_position (session_id, position) VALUES (?,?)
			ON CONFLICT(session_id) DO UPDATE SET position=excluded.position`)
		if err != nil {
			return err
		}
		defer stmt.Close()
		for position, id := range members {
			if _, err := stmt.ExecContext(ctx, id, position); err != nil {
				return err
			}
		}
		return nil
	})
	if rejected, ok := err.(kanbanRejected); ok {
		return nil, &ErrorBody{Code: rejected.code, Message: rejected.message}
	}
	if err != nil {
		return nil, unavailable
	}
	if o.options.OnSessionsChanged != nil {
		o.options.OnSessionsChanged()
	}
	return map[string]any{}, nil
}
