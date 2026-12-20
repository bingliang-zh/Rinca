// Diagnostics and the legacy device-local Kanban snapshot import.

package fleetgateway

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
)

// escapeSequence matches the CSI sequences cleanDiagnostic strips.
var escapeSequence = regexp.MustCompile("\x1b\\[[0-?-]*[ -/]*[@-~]")

var bearerPattern = regexp.MustCompile(`(?i)\bBearer\s+\S+`)
var secretPattern = regexp.MustCompile(`(?i)\b(api[_-]?key|token|secret|authorization)(\s*[=:]\s*)[^\s,;]+`)
var tokenShapePattern = regexp.MustCompile(`\b(?:sk|ghp|github_pat)-[A-Za-z0-9_-]{12,}\b`)
var localPathPattern = regexp.MustCompile(`(?:/[^\s:]+){2,}`)

// CleanDiagnostic reduces one diagnostic line to something safe to ship: no
// terminal controls, no bearer/header secrets, no provider key shapes, no
// local paths, bounded in size.
func CleanDiagnostic(value string) string {
	cleaned := escapeSequence.ReplaceAllString(value, "")
	cleaned = bearerPattern.ReplaceAllString(cleaned, "Bearer [redacted]")
	cleaned = secretPattern.ReplaceAllString(cleaned, "${1}${2}[redacted]")
	cleaned = tokenShapePattern.ReplaceAllString(cleaned, "[redacted]")
	cleaned = localPathPattern.ReplaceAllString(cleaned, "[local path]")
	return truncate(cleaned, 8192)
}

// kanbanSnapshot is the retired `<Pi sessions>/.fleet-kanban.json` format.
// Only judgment statuses are imported; fingerprints are recomputed (spec 66).
type kanbanSnapshot struct {
	Version  int `json:"version"`
	Sessions map[string]struct {
		Status string `json:"status"`
	} `json:"sessions"`
}

const kanbanFileName = ".fleet-kanban.json"

// readKanban loads the snapshot when it is a small regular file with the
// version this gateway understands. Any failure is "no projection": sessions.list
// must never fail because of an optional local classifier.
func readKanban(sessionsDir string) *kanbanSnapshot {
	if sessionsDir == "" {
		return nil
	}
	path := sessionsDir + string(os.PathSeparator) + kanbanFileName
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 8*1024*1024 {
		return nil
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var snapshot kanbanSnapshot
	if json.Unmarshal(contents, &snapshot) != nil || snapshot.Version != 1 || snapshot.Sessions == nil {
		return nil
	}
	return &snapshot
}

// cleanCommandDescription sanitizes and bounds one catalog description.
func cleanCommandDescription(value string) string {
	return truncate(CleanDiagnostic(value), 256)
}

// boundedEvents keeps the newest bounded diagnostics of one session.
type boundedEvents struct {
	events []string
}

func (e *boundedEvents) push(message string) {
	if message == "" {
		return
	}
	e.events = append(e.events, truncate(CleanDiagnostic(message), 1000))
	if len(e.events) > 20 {
		e.events = e.events[len(e.events)-20:]
	}
}

func (e *boundedEvents) all() []string {
	if len(e.events) == 0 {
		return []string{}
	}
	return e.events
}

// joinLines is a debugging aid kept close to the sanitizer it follows.
func joinLines(lines []string) string { return strings.Join(lines, "\n") }
