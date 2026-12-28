package fleetgateway

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func writeTestTranscript(t *testing.T, dir, name, id string, messages int) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	content := `{"type":"session","id":"` + id + `","cwd":"/tmp","timestamp":"2026-12-28T00:00:00.000Z","version":3}` + "\n"
	for i := 0; i < messages; i++ {
		content += `{"type":"message","message":{"role":"user","content":"hi","timestamp":1798416000000}}` + "\n"
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestPiSessionsCacheSkipsUnchangedFilesAndRefreshesModified(t *testing.T) {
	agentDir := t.TempDir()
	projDir := filepath.Join(agentDir, "sessions", "--tmp--")
	p1 := writeTestTranscript(t, projDir, "2026-12-28T00-00-01_s1.jsonl", "s1", 1)
	p2 := writeTestTranscript(t, projDir, "2026-12-28T00-00-02_s2.jsonl", "s2", 2)
	p3 := writeTestTranscript(t, projDir, "2026-12-28T00-00-03_s3.jsonl", "s3", 3)

	var mu sync.Mutex
	parsed := map[string]int{}
	catalog := NewPiSessions(agentDir)
	catalog.onParse = func(path string) {
		mu.Lock()
		parsed[path]++
		mu.Unlock()
	}

	// Cold ListAll parses all 3 transcripts once.
	all, err := catalog.ListAll()
	if err != nil {
		t.Fatalf("cold ListAll: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("cold ListAll count = %d, want 3", len(all))
	}
	if parsed[p1] != 1 || parsed[p2] != 1 || parsed[p3] != 1 {
		t.Fatalf("cold parse counts = %v, want 1 each", parsed)
	}

	// Warm ListAll and FindByID must NOT re-parse unchanged files.
	if _, err := catalog.ListAll(); err != nil {
		t.Fatalf("warm ListAll: %v", err)
	}
	matches, err := catalog.FindByID("s2")
	if err != nil || len(matches) != 1 || matches[0].MessageCount != 2 {
		t.Fatalf("FindByID(s2) = (%v, %v), want 1 match with 2 messages", matches, err)
	}
	if parsed[p1] != 1 || parsed[p2] != 1 || parsed[p3] != 1 {
		t.Fatalf("warm reads re-parsed unchanged files: %v", parsed)
	}

	// Modifying p2 (appending a message) must re-parse ONLY p2 and update MessageCount.
	f, err := os.OpenFile(p2, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"message","message":{"role":"assistant","content":"ok","timestamp":1798416005000}}` + "\n")
	_ = f.Close()
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(p2, future, future)

	matches, err = catalog.FindByID("s2")
	if err != nil || len(matches) != 1 || matches[0].MessageCount != 3 {
		t.Fatalf("updated FindByID(s2) = (%v, %v), want 3 messages", matches, err)
	}
	if parsed[p1] != 1 || parsed[p2] != 2 || parsed[p3] != 1 {
		t.Fatalf("after modifying p2, parse counts = %v, want p1=1 p2=2 p3=1", parsed)
	}

	// Deleting p3 removes it from subsequent ListAll/FindByID without re-parsing p1/p2.
	if err := os.Remove(p3); err != nil {
		t.Fatal(err)
	}
	all, err = catalog.ListAll()
	if err != nil || len(all) != 2 {
		t.Fatalf("after delete ListAll = (%d, %v), want 2", len(all), err)
	}
	if parsed[p1] != 1 || parsed[p2] != 2 {
		t.Fatalf("after delete, unchanged files re-parsed: %v", parsed)
	}
}

func TestPiSessionsIncrementalAppendAndRewriteFallback(t *testing.T) {
	agentDir := t.TempDir()
	projDir := filepath.Join(agentDir, "sessions", "--tmp--")
	p := writeTestTranscript(t, projDir, "2026-12-28T00-00-01_s1.jsonl", "s1", 2)

	catalog := NewPiSessions(agentDir)
	all, err := catalog.ListAll()
	if err != nil || len(all) != 1 || all[0].MessageCount != 2 {
		t.Fatalf("initial ListAll = (%v, %v), want 1 session with 2 messages", all, err)
	}

	// Append an assistant message with trailing fields + a session_info rename.
	f, err := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"message","message":{"role":"assistant","content":"hi","timestamp":1798416099000,"responseId":"r1","durationMs":120}}` + "\n")
	_, _ = f.WriteString(`{"type":"session_info","name":"Renamed Session"}` + "\n")
	_ = f.Close()
	future := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(p, future, future)

	all, err = catalog.ListAll()
	if err != nil || len(all) != 1 {
		t.Fatalf("after append ListAll = (%v, %v), want 1", all, err)
	}
	if all[0].MessageCount != 3 || all[0].Name != "Renamed Session" || all[0].Modified.UnixMilli() != 1798416099000 {
		t.Fatalf("after append got %+v, want msgs=3 name=Renamed Session mod=1798416099000", all[0])
	}

	// Rewriting the file with a different session ID and larger size must fall back to full parse.
	writeTestTranscript(t, projDir, "2026-12-28T00-00-01_s1.jsonl", "s1-rewritten", 5)
	future2 := time.Now().Add(4 * time.Second)
	_ = os.Chtimes(p, future2, future2)

	all, err = catalog.ListAll()
	if err != nil || len(all) != 1 || all[0].ID != "s1-rewritten" || all[0].MessageCount != 5 {
		t.Fatalf("after rewrite got (%+v, %v), want id=s1-rewritten msgs=5", all, err)
	}
}

func TestPiSessionsCoalescesConcurrentListAll(t *testing.T) {
	agentDir := t.TempDir()
	projDir := filepath.Join(agentDir, "sessions", "--tmp--")
	writeTestTranscript(t, projDir, "2026-12-28T00-00-01_s1.jsonl", "s1", 1)

	var mu sync.Mutex
	parses := 0
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	catalog := NewPiSessions(agentDir)
	catalog.onParse = func(string) {
		mu.Lock()
		parses++
		mu.Unlock()
		select {
		case entered <- struct{}{}:
		default:
		}
		<-release
	}

	var wg sync.WaitGroup
	results := make([][]SessionInfo, 4)
	errs := make([]error, 4)
	wg.Add(1)
	go func() {
		defer wg.Done()
		results[0], errs[0] = catalog.ListAll()
	}()
	<-entered
	for i := 1; i < 4; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx], errs[idx] = catalog.ListAll()
		}(i)
	}
	time.Sleep(20 * time.Millisecond)
	close(release)
	wg.Wait()

	if parses != 1 {
		t.Fatalf("concurrent cold ListAll parsed %d times, want 1", parses)
	}
	for i := 0; i < 4; i++ {
		if errs[i] != nil || len(results[i]) != 1 || results[i][0].ID != "s1" {
			t.Fatalf("caller %d got (%v, %v), want [s1]", i, results[i], errs[i])
		}
	}
}
