// The Pi session change publisher. Spec 62: "The Gateway periodically compares
// Pi's persisted session IDs and sends sessions.changed to each connected Hub
// when new sessions appear. The event carries no session data; Hub forwards an
// invalidation… Clients reload the list on an event and on reconnect." The
// retired Node gateway watched the Pi sessions tree with a 250 ms debounce;
// this keeps that debounce window and the same "publish only on a real change"
// rule, and observes the tree through Pi's own directory layout instead of a
// second filesystem dependency.
//
// A monitoring failure is never an empty list: an unreadable session tree
// publishes nothing and the next comparison retries (spec 62).

package fleetgateway

import (
	"context"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// SessionChangeInterval is how often the persisted session set is compared;
// SessionChangeDebounce is the window a detected change waits out so one burst
// of Pi writes publishes once, matching the retired gateway's watcher.
const (
	SessionChangeInterval = time.Second
	SessionChangeDebounce = 250 * time.Millisecond
)

// SessionChangePublisher republishes the Gateway's session list to its Hubs.
type SessionChangePublisher struct {
	sessionsDir string
	onChange    func()
	interval    time.Duration
	debounce    time.Duration

	fingerprint string
	primed      bool
}

// NewSessionChangePublisher watches one Pi sessions root
// (`<agent dir>/sessions`) and calls onChange when its contents change.
func NewSessionChangePublisher(sessionsDir string, onChange func()) *SessionChangePublisher {
	return &SessionChangePublisher{
		sessionsDir: sessionsDir, onChange: onChange,
		interval: SessionChangeInterval, debounce: SessionChangeDebounce,
	}
}

// Run compares until ctx ends and returns the ctx error.
func (p *SessionChangePublisher) Run(ctx context.Context) error {
	if p.sessionsDir == "" || p.onChange == nil {
		<-ctx.Done()
		return ctx.Err()
	}
	ticker := time.NewTicker(p.interval)
	defer ticker.Stop()
	for {
		p.poll()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// poll publishes one change once the debounce window has passed.
func (p *SessionChangePublisher) poll() {
	fingerprint, err := p.state()
	if err != nil {
		return
	}
	first := !p.primed
	changed := fingerprint != p.fingerprint
	p.fingerprint = fingerprint
	p.primed = true
	if first || !changed {
		// The first read establishes the baseline; it is not a change.
		return
	}
	timer := time.NewTimer(p.debounce)
	defer timer.Stop()
	<-timer.C
	p.onChange()
}

// state fingerprints the session tree: each transcript's path plus the size and
// modification time that identify its current revision, and the Kanban
// snapshot's own revision. The retired gateway published on transcript writes
// and on a replaced snapshot, so both belong here; the snapshot's atomic-write
// temp files are excluded so the classifier's own write pattern cannot churn.
func (p *SessionChangePublisher) state() (string, error) {
	projectDirectories, err := os.ReadDir(p.sessionsDir)
	if err != nil {
		return "", err
	}
	lines := make([]string, 0, 32)
	for _, project := range projectDirectories {
		if !project.IsDir() && project.Type()&os.ModeSymlink == 0 {
			continue
		}
		projectPath := filepath.Join(p.sessionsDir, project.Name())
		entries, err := os.ReadDir(projectPath)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			name := entry.Name()
			if entry.IsDir() || !strings.HasSuffix(name, ".jsonl") {
				continue
			}
			info, err := os.Stat(filepath.Join(projectPath, name))
			if err != nil {
				continue
			}
			lines = append(lines, project.Name()+"/"+name+"@"+
				strconv.FormatInt(info.Size(), 10)+"@"+
				strconv.FormatInt(info.ModTime().UnixNano(), 10))
		}
	}
	if info, err := os.Stat(filepath.Join(p.sessionsDir, kanbanFileName)); err == nil {
		lines = append(lines, kanbanFileName+"@"+
			strconv.FormatInt(info.Size(), 10)+"@"+
			strconv.FormatInt(info.ModTime().UnixNano(), 10))
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n"), nil
}

// sessionFingerprintLines is a debugging aid for focused tests.
func sessionFingerprintLines(fingerprint string) []string {
	if fingerprint == "" {
		return nil
	}
	return strings.Split(fingerprint, "\n")
}
