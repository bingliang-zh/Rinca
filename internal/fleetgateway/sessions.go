// The Pi session catalog: discovery of persisted sessions from Pi's own agent
// directory layout (spec 61: session-file discovery follows Pi's published
// layout and never hardcodes a path dialect beyond it).
//
// Pi keeps one directory per working directory under
// `<agent dir>/sessions/<encoded cwd>/`, each holding `<timestamp>_<uuid>.jsonl`
// transcripts whose first line is the session header. A file whose first entry
// is not a session header is not a session; one unreadable file must not hide
// the others.

package fleetgateway

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// SessionInfo is one persisted Pi session, as Pi's own catalog reports it.
type SessionInfo struct {
	ID           string
	Path         string
	Cwd          string
	Name         string
	Created      time.Time
	Modified     time.Time
	MessageCount int
}

// SessionCatalog is the read side of Pi's session store. The gateway lists,
// resolves and deletes persisted sessions through it; the worker executes
// inside a session file it resolved here.
type SessionCatalog interface {
	ListAll() ([]SessionInfo, error)
	// FindByID resolves one session ID to its transcripts; more than one match
	// is a conflict, never a guess.
	FindByID(id string) ([]SessionInfo, error)
	// SessionsDir is the Pi sessions root: the Kanban snapshot lives beside the
	// transcripts and the session watcher watches this tree.
	SessionsDir() string
	// Delete removes one resolved session file the way Pi does: try the system
	// `trash` command first, fall back to unlinking exactly that file.
	Delete(sessionPath string) error
}

type cachedSession struct {
	modTime int64
	size    int64
	valid   bool
	info    SessionInfo
}

// PiSessions is the Pi-layout session catalog over the local disk, backed by
// an incremental (mtime, size) in-memory cache so ListAll and FindByID never
// re-read unchanged transcripts.
type PiSessions struct {
	agentDir string
	// trash runs the system trash command when it exists ("" disables it).
	trash func(path string) error

	mu      sync.Mutex
	cache   map[string]cachedSession
	onParse func(path string) // optional test hook invoked on disk parse
}

// NewPiSessions binds the catalog to one Pi agent directory
// (PI_CODING_AGENT_DIR or ~/.pi/agent).
func NewPiSessions(agentDir string) *PiSessions {
	return &PiSessions{
		agentDir: agentDir,
		trash:    runTrashCommand,
		cache:    map[string]cachedSession{},
	}
}

// SessionsDir is `<agent dir>/sessions`.
func (s *PiSessions) SessionsDir() string {
	if s.agentDir == "" {
		return ""
	}
	return filepath.Join(s.agentDir, "sessions")
}

// AgentDir is the Pi agent directory this catalog reads.
func (s *PiSessions) AgentDir() string { return s.agentDir }

// sessionHeader is the first entry of a Pi transcript.
type sessionHeader struct {
	Type      string `json:"type"`
	ID        string `json:"id"`
	Cwd       string `json:"cwd"`
	Timestamp string `json:"timestamp"`
	Version   *int   `json:"version"`
}

// ListAll walks the session tree newest-first, the order Pi publishes.
func (s *PiSessions) ListAll() ([]SessionInfo, error) {
	root := s.SessionsDir()
	if root == "" {
		return nil, nil
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	type candidate struct {
		path    string
		modTime int64
		size    int64
	}
	var candidates []candidate
	for _, entry := range entries {
		if !entry.IsDir() && entry.Type()&os.ModeSymlink == 0 {
			continue
		}
		dirPath := filepath.Join(root, entry.Name())
		files, err := os.ReadDir(dirPath)
		if err != nil {
			continue
		}
		for _, file := range files {
			if file.IsDir() || !strings.HasSuffix(file.Name(), ".jsonl") {
				continue
			}
			fullPath := filepath.Join(dirPath, file.Name())
			stat, err := os.Stat(fullPath)
			if err != nil || !stat.Mode().IsRegular() {
				continue
			}
			candidates = append(candidates, candidate{
				path:    fullPath,
				modTime: stat.ModTime().UnixNano(),
				size:    stat.Size(),
			})
		}
	}

	s.mu.Lock()
	prevCache := make(map[string]cachedSession, len(s.cache))
	for k, v := range s.cache {
		prevCache[k] = v
	}
	onParse := s.onParse
	s.mu.Unlock()

	nextCache := make(map[string]cachedSession, len(candidates))
	sessions := make([]SessionInfo, 0, len(candidates))
	for _, item := range candidates {
		if cached, hit := prevCache[item.path]; hit && cached.modTime == item.modTime && cached.size == item.size {
			nextCache[item.path] = cached
			if cached.valid {
				sessions = append(sessions, cached.info)
			}
			continue
		}
		if onParse != nil {
			onParse(item.path)
		}
		info, ok := readSessionInfo(item.path)
		nextCache[item.path] = cachedSession{
			modTime: item.modTime,
			size:    item.size,
			valid:   ok,
			info:    info,
		}
		if ok {
			sessions = append(sessions, info)
		}
	}

	s.mu.Lock()
	s.cache = nextCache
	s.mu.Unlock()
	sort.SliceStable(sessions, func(i, j int) bool {
		if !sessions[i].Modified.Equal(sessions[j].Modified) {
			return sessions[i].Modified.After(sessions[j].Modified)
		}
		return filepath.Base(sessions[i].Path) > filepath.Base(sessions[j].Path)
	})
	return sessions, nil
}

// sessionEntry is one transcript line: the header, a message, or metadata.
type sessionEntry struct {
	Type      string          `json:"type"`
	Name      string          `json:"name"`
	Message   json.RawMessage `json:"message"`
	Timestamp any             `json:"timestamp"`
}

// readSessionInfo reads one transcript's header and message count. Discovery
// is bounded: a file whose header is not the first entry is not a session.
func readSessionInfo(path string) (SessionInfo, bool) {
	file, err := os.Open(path)
	if err != nil {
		return SessionInfo{}, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return SessionInfo{}, false
	}
	var header *sessionHeader
	session := SessionInfo{Path: path}
	lastActivity := int64(0)
	err = scanLines(file, func(line []byte) error {
		var entry sessionEntry
		if json.Unmarshal(line, &entry) != nil {
			return nil
		}
		if header == nil {
			var candidate sessionHeader
			if json.Unmarshal(line, &candidate) != nil || candidate.Type != "session" || candidate.ID == "" {
				return errStopScan
			}
			header = &candidate
			return nil
		}
		if entry.Type == "session_info" {
			session.Name = strings.TrimSpace(entry.Name)
		}
		if entry.Type != "message" {
			return nil
		}
		session.MessageCount++
		if stamp, ok := messageActivityTime(entry); ok && stamp > lastActivity {
			lastActivity = stamp
		}
		return nil
	})
	if err != nil && !errors.Is(err, errStopScan) {
		return SessionInfo{}, false
	}
	if header == nil {
		return SessionInfo{}, false
	}
	created, parseErr := time.Parse(time.RFC3339Nano, header.Timestamp)
	session.ID = header.ID
	session.Cwd = header.Cwd
	if parseErr == nil {
		session.Created = created
	}
	switch {
	case lastActivity > 0:
		session.Modified = time.UnixMilli(lastActivity)
	case parseErr == nil:
		session.Modified = created
	default:
		session.Modified = info.ModTime()
	}
	if session.Modified.IsZero() {
		session.Modified = info.ModTime()
	}
	return session, true
}

// messageActivityTime mirrors Pi's activity clock: a numeric message timestamp,
// else the entry's own numeric timestamp.
func messageActivityTime(entry sessionEntry) (int64, bool) {
	var message struct {
		Timestamp any `json:"timestamp"`
	}
	if json.Unmarshal(entry.Message, &message) == nil {
		if stamp, ok := numericStamp(message.Timestamp); ok {
			return stamp, true
		}
	}
	return numericStamp(entry.Timestamp)
}

func numericStamp(value any) (int64, bool) {
	switch stamp := value.(type) {
	case float64:
		return int64(stamp), true
	case string:
		parsed, err := time.Parse(time.RFC3339Nano, stamp)
		if err != nil {
			return 0, false
		}
		return parsed.UnixMilli(), true
	}
	return 0, false
}

var errStopScan = errors.New("stop")

// scanLines feeds each non-empty line to visit until the file ends or visit
// returns errStopScan, streaming without per-line slice re-copying or line
// length limits.
func scanLines(file *os.File, visit func(line []byte) error) error {
	reader := bufio.NewReaderSize(file, 64*1024)
	var overflow bytes.Buffer
	for {
		fragment, err := reader.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			overflow.Write(fragment)
			continue
		}
		var line []byte
		if overflow.Len() > 0 {
			overflow.Write(fragment)
			line = overflow.Bytes()
		} else {
			line = fragment
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			if visitErr := visit(trimmed); visitErr != nil {
				return visitErr
			}
		}
		overflow.Reset()
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

// Delete resolves the session file and removes it the way Pi does: the system
// `trash` command first, unlink only that file as the fallback. It never
// deletes a working directory and never stops an independently launched Pi.
func (s *PiSessions) Delete(sessionPath string) error {
	if !filepath.IsAbs(sessionPath) || filepath.Ext(sessionPath) != ".jsonl" {
		return errors.New("session mutation path is not a session file")
	}
	if s.trash != nil {
		if err := s.trash(sessionPath); err == nil {
			s.mu.Lock()
			delete(s.cache, sessionPath)
			s.mu.Unlock()
			return nil
		}
	}
	err := os.Remove(sessionPath)
	if errors.Is(err, os.ErrNotExist) {
		err = nil
	}
	if err == nil {
		s.mu.Lock()
		delete(s.cache, sessionPath)
		s.mu.Unlock()
	}
	return err
}

// FindByID resolves one session ID to its unique transcript.
func (s *PiSessions) FindByID(id string) ([]SessionInfo, error) {
	all, err := s.ListAll()
	if err != nil {
		return nil, err
	}
	matches := make([]SessionInfo, 0, 1)
	for _, session := range all {
		if session.ID == id {
			matches = append(matches, session)
		}
	}
	return matches, nil
}
