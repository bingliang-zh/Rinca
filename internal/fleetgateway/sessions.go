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
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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
	modTime      int64
	size         int64
	lastActivity int64
	headerLine   []byte
	valid        bool
	info         SessionInfo
}

type listFlight struct {
	done     chan struct{}
	sessions []SessionInfo
	err      error
}

// PiSessions is the Pi-layout session catalog over the local disk, backed by
// an incremental (mtime, size) in-memory cache so ListAll and FindByID never
// re-read unchanged transcripts.
type PiSessions struct {
	agentDir string
	// trash runs the system trash command when it exists ("" disables it).
	trash func(path string) error

	mu       sync.Mutex
	cache    map[string]cachedSession
	inFlight *listFlight
	onParse  func(path string) // optional test hook invoked on disk parse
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
// Concurrent callers coalesce onto one in-flight scan so cold or burst reads
// never parse the same transcripts redundantly.
func (s *PiSessions) ListAll() ([]SessionInfo, error) {
	s.mu.Lock()
	if flight := s.inFlight; flight != nil {
		s.mu.Unlock()
		<-flight.done
		if flight.err != nil {
			return nil, flight.err
		}
		out := make([]SessionInfo, len(flight.sessions))
		copy(out, flight.sessions)
		return out, nil
	}
	flight := &listFlight{done: make(chan struct{})}
	s.inFlight = flight
	s.mu.Unlock()

	sessions, err := s.listAllUncoalesced()

	s.mu.Lock()
	flight.sessions = sessions
	flight.err = err
	s.inFlight = nil
	close(flight.done)
	s.mu.Unlock()

	if err != nil {
		return nil, err
	}
	out := make([]SessionInfo, len(sessions))
	copy(out, sessions)
	return out, nil
}

func (s *PiSessions) listAllUncoalesced() ([]SessionInfo, error) {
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

	type missItem struct {
		candidate candidate
		prev      cachedSession
		hasPrev   bool
	}
	nextCache := make(map[string]cachedSession, len(candidates))
	sessions := make([]SessionInfo, 0, len(candidates))
	var misses []missItem
	for _, item := range candidates {
		if cached, hit := prevCache[item.path]; hit {
			if cached.modTime == item.modTime && cached.size == item.size {
				nextCache[item.path] = cached
				if cached.valid {
					sessions = append(sessions, cached.info)
				}
				continue
			}
			misses = append(misses, missItem{candidate: item, prev: cached, hasPrev: true})
			continue
		}
		misses = append(misses, missItem{candidate: item})
	}

	if len(misses) > 0 {
		parsed := make([]cachedSession, len(misses))
		parseOne := func(i int) {
			miss := misses[i]
			if onParse != nil {
				onParse(miss.candidate.path)
			}
			if miss.hasPrev && miss.prev.valid && miss.candidate.size > miss.prev.size && miss.prev.size > 0 && len(miss.prev.headerLine) > 0 {
				if updated, ok := readSessionInfoIncremental(miss.candidate.path, miss.prev); ok {
					updated.modTime = miss.candidate.modTime
					updated.size = miss.candidate.size
					parsed[i] = updated
					return
				}
			}
			entry := readSessionInfoEntry(miss.candidate.path)
			entry.modTime = miss.candidate.modTime
			entry.size = miss.candidate.size
			parsed[i] = entry
		}
		workers := runtime.GOMAXPROCS(0)
		if workers < 1 {
			workers = 1
		}
		if workers > len(misses) {
			workers = len(misses)
		}
		if workers == 1 {
			for i := range misses {
				parseOne(i)
			}
		} else {
			var nextIdx atomic.Int64
			var wg sync.WaitGroup
			wg.Add(workers)
			for w := 0; w < workers; w++ {
				go func() {
					defer wg.Done()
					for {
						idx := int(nextIdx.Add(1) - 1)
						if idx >= len(misses) {
							return
						}
						parseOne(idx)
					}
				}()
			}
			wg.Wait()
		}
		for i, miss := range misses {
			entry := parsed[i]
			nextCache[miss.candidate.path] = entry
			if entry.valid {
				sessions = append(sessions, entry.info)
			}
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
	Type      string `json:"type"`
	Name      string `json:"name"`
	Timestamp any    `json:"timestamp"`
	Message   struct {
		Timestamp any `json:"timestamp"`
	} `json:"message"`
}

var (
	prefixMessage     = []byte(`{"type":"message",`)
	suffixDoubleBrace = []byte(`}}`)
	keyTimestamp      = []byte(`,"timestamp":`)
	tokenMessage      = []byte(`"message"`)
	tokenSessionInfo  = []byte(`"session_info"`)
)

// extractMessageFast handles standard compact Pi message lines without
// json.Unmarshal over megabytes of tool output or base64 image payloads.
// Because double quotes inside JSON strings are always escaped as \", an
// unescaped ,"timestamp":<digits>(,|}) near the end of the line is a real
// JSON property key.
func extractMessageFast(line []byte) (stamp int64, hasStamp bool, matched bool) {
	if !bytes.HasPrefix(line, prefixMessage) || !bytes.HasSuffix(line, suffixDoubleBrace) {
		return 0, false, false
	}
	tailStart := len(line) - 512
	if tailStart < 0 {
		tailStart = 0
	}
	tail := line[tailStart : len(line)-2]
	if idx := bytes.LastIndex(tail, keyTimestamp); idx >= 0 {
		rest := tail[idx+len(keyTimestamp):]
		end := 0
		for end < len(rest) && rest[end] >= '0' && rest[end] <= '9' {
			end++
		}
		if end > 0 && end <= 20 && (end == len(rest) || rest[end] == ',' || rest[end] == '}') {
			if n, err := strconv.ParseInt(string(rest[:end]), 10, 64); err == nil {
				return n, true, true
			}
		}
	}
	return 0, false, false
}

func applyTranscriptLine(line []byte, session *SessionInfo, lastActivity *int64) {
	if stamp, hasStamp, matched := extractMessageFast(line); matched {
		session.MessageCount++
		if hasStamp && stamp > *lastActivity {
			*lastActivity = stamp
		}
		return
	}
	// Lines that contain neither "message" nor "session_info" cannot affect
	// SessionInfo metadata (Name, MessageCount, or Modified).
	if !bytes.Contains(line, tokenMessage) && !bytes.Contains(line, tokenSessionInfo) {
		return
	}
	var entry sessionEntry
	if json.Unmarshal(line, &entry) != nil {
		return
	}
	if entry.Type == "session_info" {
		session.Name = strings.TrimSpace(entry.Name)
		return
	}
	if entry.Type != "message" {
		return
	}
	session.MessageCount++
	if stamp, ok := messageActivityTime(entry); ok && stamp > *lastActivity {
		*lastActivity = stamp
	}
}

// readSessionInfo reads one transcript's header and message count. Discovery
// is bounded: a file whose header is not the first entry is not a session.
func readSessionInfo(path string) (SessionInfo, bool) {
	entry := readSessionInfoEntry(path)
	return entry.info, entry.valid
}

func readSessionInfoEntry(path string) cachedSession {
	file, err := os.Open(path)
	if err != nil {
		return cachedSession{}
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return cachedSession{}
	}
	var header *sessionHeader
	var headerLine []byte
	session := SessionInfo{Path: path}
	lastActivity := int64(0)
	err = scanLines(file, func(line []byte) error {
		if header == nil {
			var candidate sessionHeader
			if json.Unmarshal(line, &candidate) != nil || candidate.Type != "session" || candidate.ID == "" {
				return errStopScan
			}
			header = &candidate
			headerLine = append([]byte(nil), line...)
			return nil
		}
		applyTranscriptLine(line, &session, &lastActivity)
		return nil
	})
	if err != nil && !errors.Is(err, errStopScan) {
		return cachedSession{}
	}
	if header == nil {
		return cachedSession{}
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
	return cachedSession{
		lastActivity: lastActivity,
		headerLine:   headerLine,
		valid:        true,
		info:         session,
	}
}

// readSessionInfoIncremental scans only the bytes appended after prev.size when
// the file's header line and previous line boundary are intact.
func readSessionInfoIncremental(path string, prev cachedSession) (cachedSession, bool) {
	file, err := os.Open(path)
	if err != nil {
		return cachedSession{}, false
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= prev.size {
		return cachedSession{}, false
	}
	// Confirm the previous scan ended on a newline boundary.
	var boundary [1]byte
	if _, err := file.ReadAt(boundary[:], prev.size-1); err != nil || boundary[0] != '\n' {
		return cachedSession{}, false
	}
	// Confirm the session header line has not been rewritten.
	headerBuf := make([]byte, len(prev.headerLine)+2)
	n, err := file.ReadAt(headerBuf, 0)
	if (err != nil && !errors.Is(err, io.EOF)) || n < len(prev.headerLine) {
		return cachedSession{}, false
	}
	firstLine := headerBuf[:n]
	if nl := bytes.IndexByte(firstLine, '\n'); nl >= 0 {
		firstLine = firstLine[:nl]
	}
	if !bytes.Equal(bytes.TrimSpace(firstLine), prev.headerLine) {
		return cachedSession{}, false
	}
	if _, err := file.Seek(prev.size, io.SeekStart); err != nil {
		return cachedSession{}, false
	}
	session := prev.info
	lastActivity := prev.lastActivity
	err = scanLines(file, func(line []byte) error {
		applyTranscriptLine(line, &session, &lastActivity)
		return nil
	})
	if err != nil {
		return cachedSession{}, false
	}
	if lastActivity > 0 {
		session.Modified = time.UnixMilli(lastActivity)
	}
	return cachedSession{
		lastActivity: lastActivity,
		headerLine:   prev.headerLine,
		valid:        true,
		info:         session,
	}, true
}

// messageActivityTime mirrors Pi's activity clock: a numeric message timestamp,
// else the entry's own numeric timestamp.
func messageActivityTime(entry sessionEntry) (int64, bool) {
	if stamp, ok := numericStamp(entry.Message.Timestamp); ok {
		return stamp, true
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
