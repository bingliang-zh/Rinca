package comfyops

import (
	"bufio"
	"context"
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode"
)

const maxModelBytes = 256 << 30

func safeName(v string) bool {
	return v != "" && !strings.HasPrefix(v, ".") && !strings.ContainsAny(v, "/\\:") && strings.IndexFunc(v, unicode.IsControl) < 0 && filepath.IsLocal(v)
}
func (s *service) inventory(w http.ResponseWriter, r *http.Request) {
	rows := []object{}
	err := filepath.WalkDir(s.models, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if path == s.models {
			if !d.IsDir() {
				return fs.ErrInvalid
			}
			return nil
		}
		if !safeName(d.Name()) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, _ := filepath.Rel(s.models, path)
		cat, file, ok := strings.Cut(filepath.ToSlash(rel), "/")
		if !ok {
			return nil
		}
		st, e := d.Info()
		if e != nil {
			return e
		}
		rows = append(rows, object{"category": cat, "filename": file, "sizeBytes": st.Size(), "modifiedAt": st.ModTime().UnixMilli()})
		return nil
	})
	if err != nil {
		fail(w, 503, "model inventory unavailable")
		return
	}
	reply(w, 200, object{"models": rows})
}

type download struct {
	JobID      string `json:"jobId"`
	Category   string `json:"category"`
	Filename   string `json:"filename"`
	Status     string `json:"status"`
	Downloaded int64  `json:"downloadedBytes"`
	Total      *int64 `json:"totalBytes"`
	Started    int64  `json:"startedAt"`
	Updated    int64  `json:"updatedAt"`
	Completed  *int64 `json:"completedAt"`
	Error      string `json:"error,omitempty"`
	CanCancel  bool   `json:"canCancel"`
	actor      string
	cancel     context.CancelFunc
}

func allowed(u *url.URL) bool {
	if u.Scheme != "https" || u.User != nil || u.Port() != "" && u.Port() != "443" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	for _, name := range []string{"huggingface.co", "hf.co", "civitai.com", "github.com", "raw.githubusercontent.com", "release-assets.githubusercontent.com"} {
		if host == name || strings.HasSuffix(host, "."+name) {
			return true
		}
	}
	return false
}
func (s *service) changeModel(w http.ResponseWriter, r *http.Request) {
	var b struct{ Category, Filename, URL, ActorID string }
	if !input(r, &b) || !safeName(b.Category) {
		fail(w, 400, "invalid category")
		return
	}
	parts := strings.Split(b.Filename, "/")
	for _, part := range parts {
		if !safeName(part) {
			fail(w, 400, "invalid filename")
			return
		}
	}
	del := r.URL.Path == "/v1/models/delete"
	u, err := url.Parse(b.URL)
	if !del && (err != nil || !allowed(u)) {
		fail(w, 400, "unsupported download URL")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	root, err := os.OpenRoot(s.models)
	if err != nil {
		fail(w, 503, "models unavailable")
		return
	}
	defer root.Close()
	name := b.Category
	for _, part := range parts {
		st, e := root.Lstat(name)
		if !del && errors.Is(e, fs.ErrNotExist) {
			if e = root.Mkdir(name, 0755); e == nil {
				st, e = root.Lstat(name)
			}
		}
		if e != nil || !st.IsDir() {
			fail(w, 400, "invalid model directory")
			return
		}
		name = filepath.Join(name, part)
	}
	var oldest *download
	for id, j := range s.jobs {
		if j.Category == b.Category && j.Filename == b.Filename {
			if j.Completed == nil {
				fail(w, 409, "download in progress")
				return
			}
			if del {
				delete(s.jobs, id)
			}
		}
		if j.Completed != nil && (oldest == nil || j.Updated < oldest.Updated) {
			oldest = j
		}
	}
	info, e := root.Lstat(name)
	if del {
		if e != nil || !info.Mode().IsRegular() || root.Remove(name) != nil {
			fail(w, 400, "cannot delete model")
			return
		}
		reply(w, 200, object{"ok": true, "category": b.Category, "filename": b.Filename})
		return
	}
	if !errors.Is(e, fs.ErrNotExist) {
		fail(w, 409, "model already exists")
		return
	}
	if len(s.jobs) >= 256 {
		if oldest == nil {
			fail(w, 429, "download queue full")
			return
		}
		delete(s.jobs, oldest.JobID)
	}
	if u.Hostname() == "huggingface.co" {
		u.Path = strings.Replace(u.Path, "/blob/", "/resolve/", 1)
	}
	now := time.Now().UnixMilli()
	ctx, cancel := context.WithTimeout(context.Background(), 24*time.Hour)
	j := &download{JobID: rand.Text(), Category: b.Category, Filename: b.Filename, actor: b.ActorID, cancel: cancel, Status: "queued", Started: now, Updated: now}
	s.jobs[j.JobID] = j
	reply(w, 202, j)
	go s.run(ctx, j, name, u.String())
}
func (s *service) downloads(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	q := r.URL.Query()
	actor, viewer, id := q.Get("actorId"), q.Get("viewerId"), r.PathValue("id")
	rows := []download{}
	for _, j := range s.jobs {
		if actor != "" && actor != j.actor {
			continue
		}
		if id != "" && id != j.JobID {
			continue
		}
		if r.Method == "POST" && j.Completed == nil {
			j.Status = "cancelling"
			j.cancel()
		}
		row := *j
		row.CanCancel = viewer == "" || viewer == j.actor
		if id != "" {
			reply(w, 200, row)
			return
		}
		rows = append(rows, row)
	}
	if id != "" {
		fail(w, 404, "download unavailable")
		return
	}
	reply(w, 200, object{"downloads": rows})
}
func (s *service) run(ctx context.Context, j *download, name, source string) {
	defer j.cancel()
	ok := false
	select {
	case s.slots <- struct{}{}:
		defer func() { <-s.slots }()
		s.mu.Lock()
		j.Status = "running"
		s.mu.Unlock()
		ok = s.transfer(ctx, j, name, source)
	case <-ctx.Done():
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now().UnixMilli()
	j.Completed = &now
	j.Updated = now
	switch {
	case ok:
		j.Status = "completed"
	case errors.Is(ctx.Err(), context.Canceled):
		j.Status = "cancelled"
	default:
		j.Status = "failed"
		j.Error = "Model download failed"
	}
}
func (s *service) transfer(ctx context.Context, j *download, name, source string) bool {
	client := http.Client{CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if len(via) > 8 || !allowed(req.URL) {
			return http.ErrUseLastResponse
		}
		return nil
	}}
	req, e := http.NewRequestWithContext(ctx, "GET", source, nil)
	if e != nil {
		return false
	}
	res, e := client.Do(req)
	if e != nil {
		return false
	}
	defer res.Body.Close()
	content := strings.ToLower(res.Header.Get("Content-Type"))
	if res.StatusCode != 200 || res.ContentLength > maxModelBytes || strings.Contains(content, "html") || strings.Contains(content, "json") {
		return false
	}
	reader := bufio.NewReader(res.Body)
	prefix, _ := reader.Peek(512)
	sample := strings.ToLower(strings.TrimSpace(string(prefix)))
	if sample == "" || strings.HasPrefix(sample, "<") || strings.HasPrefix(sample, "version https://git-lfs") {
		return false
	}
	root, e := os.OpenRoot(s.models)
	if e != nil {
		return false
	}
	defer root.Close()
	tmp := filepath.Join(filepath.Dir(name), ".partial-"+j.JobID)
	f, e := root.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if e != nil {
		return false
	}
	defer root.Remove(tmp)
	defer f.Close()
	if res.ContentLength >= 0 {
		s.mu.Lock()
		j.Total = &res.ContentLength
		s.mu.Unlock()
	}
	buf := make([]byte, 256<<10)
	var total int64
	for {
		n, err := reader.Read(buf)
		total += int64(n)
		if total > maxModelBytes || ctx.Err() != nil {
			return false
		}
		if _, e = f.Write(buf[:n]); e != nil {
			return false
		}
		s.mu.Lock()
		j.Downloaded = total
		j.Updated = time.Now().UnixMilli()
		s.mu.Unlock()
		if err == io.EOF {
			break
		}
		if err != nil {
			return false
		}
	}
	if f.Close() != nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return ctx.Err() == nil && root.Link(tmp, name) == nil
}
