package comfyops

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"
)

// One local mutation even across Hub pairings and configuration reloads.
var pluginLock atomic.Bool
var packageName = regexp.MustCompile(`^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$`)
var commit = regexp.MustCompile(`^[0-9a-f]{40}$`)

type entry struct{ ID, Name, Repo, Ref, Node string }

func (s *service) registry() map[string]entry {
	entries := map[string]entry{}
	var data struct{ Plugins []entry }
	raw, err := os.ReadFile(filepath.Join(s.root, "registry.json"))
	if err == nil && json.Unmarshal(raw, &data) == nil {
		for _, p := range data.Plugins {
			if packageName.MatchString(p.ID) {
				entries[p.ID] = p
			}
		}
	}
	return entries
}
func version(dir string) string {
	v, _ := os.ReadFile(filepath.Join(dir, ".rinca-version"))
	if commit.Match(v) {
		return string(v)
	}
	return ""
}
func (s *service) plugins(w http.ResponseWriter, r *http.Request) {
	nodes := filepath.Join(s.root, "custom_nodes")
	items, err := os.ReadDir(nodes)
	if err != nil {
		fail(w, 503, "plugins unavailable")
		return
	}
	rows, registry := []object{}, []object{}
	approved := s.registry()
	for _, p := range approved {
		registry = append(registry, object{"id": p.ID, "name": p.Name})
	}
	for _, d := range items {
		if !d.IsDir() || !packageName.MatchString(d.Name()) || d.Name() == "__pycache__" {
			continue
		}
		id := strings.TrimSuffix(d.Name(), ".disabled")
		_, managed := approved[id]
		rows = append(rows, object{"id": id, "enabled": id == d.Name(), "managed": managed, "version": version(filepath.Join(nodes, d.Name()))})
	}
	reply(w, 200, object{"plugins": rows, "registry": registry})
}
func command(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_TERMINAL_PROMPT=0"}
	return cmd.Run()
}
func stage(ctx context.Context, p entry, dir, overlay string) error {
	u, e := url.Parse(p.Repo)
	if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || !commit.MatchString(p.Ref) {
		return fs.ErrInvalid
	}
	if command(ctx, "git", "clone", "--no-checkout", "--", p.Repo, dir) != nil || command(ctx, "git", "-C", dir, "checkout", "--detach", p.Ref) != nil {
		return fs.ErrInvalid
	}
	if e = os.RemoveAll(filepath.Join(dir, ".git")); e != nil {
		return e
	}
	if e = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, e error) error {
		if e != nil || d.Type()&os.ModeSymlink != 0 {
			return fs.ErrInvalid
		}
		return nil
	}); e != nil {
		return e
	}
	if e = os.WriteFile(filepath.Join(dir, ".rinca-version"), []byte(p.Ref), 0600); e != nil {
		return e
	}
	if _, e = os.Stat(filepath.Join(dir, "requirements.txt")); errors.Is(e, fs.ErrNotExist) {
		return nil
	}
	image := os.Getenv("COMFYUI_WORKER_IMAGE")
	network := os.Getenv("COMFYUI_INSTALLER_NETWORK")
	if network == "" {
		network = "bridge"
	}
	if image == "" || strings.ContainsAny(dir+overlay, ",:") {
		return fs.ErrInvalid
	}
	if e = os.MkdirAll(overlay, 0755); e != nil {
		return e
	}
	return command(ctx, "docker", "run", "--rm", "--network", network, "--user", "1000:1000", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--pids-limit", "512", "--tmpfs", "/tmp:rw,nosuid,nodev,size=2g,uid=1000,gid=1000", "--mount", "type=bind,src="+dir+",dst=/candidate,readonly", "--mount", "type=bind,src="+overlay+",dst=/overlay", "--workdir", "/candidate", "--entrypoint", "python3", image, "-m", "pip", "install", "--no-input", "--no-cache-dir", "--target", "/overlay", "-r", "/candidate/requirements.txt")
}
func copyDir(src, dst string) error {
	st, e := os.Lstat(src)
	if errors.Is(e, fs.ErrNotExist) {
		return nil
	}
	if e != nil || !st.IsDir() {
		return fs.ErrInvalid
	}
	return os.CopyFS(dst, os.DirFS(src))
}
func (s *service) restartHealthy(ctx context.Context, node string) bool {
	if s.restart(ctx) != nil {
		return false
	}
	for {
		if s.read(ctx, "/system_stats") != nil {
			if nodes := s.read(ctx, "/object_info"); nodes != nil && (node == "" || nodes[node] != nil) {
				return true
			}
		}
		select {
		case <-ctx.Done():
			return false
		case <-time.After(time.Second):
		}
	}
}
func (s *service) action(w http.ResponseWriter, r *http.Request) {
	var b struct{ Action, PackageID, Version string }
	if !input(r, &b) || !packageName.MatchString(b.PackageID) || strings.HasSuffix(b.PackageID, ".disabled") {
		fail(w, 400, "invalid package")
		return
	}
	if !pluginLock.CompareAndSwap(false, true) {
		fail(w, 409, "maintenance active")
		return
	}
	defer pluginLock.Store(false)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()
	result, e := s.mutate(ctx, b.Action, b.PackageID, b.Version)
	if e != nil {
		fail(w, 400, "plugin operation failed; check registry, installer and runtime health")
		return
	}
	reply(w, 200, result)
}
func (s *service) mutate(ctx context.Context, action, id, requested string) (object, error) {
	nodes := filepath.Join(s.root, "custom_nodes")
	st, e := os.Lstat(nodes)
	if e != nil || !st.IsDir() {
		return nil, fs.ErrInvalid
	}
	work, e := os.MkdirTemp(s.root, ".ops-")
	if e != nil {
		return nil, e
	}
	defer os.RemoveAll(work)
	old, next, backup := filepath.Join(work, "before"), filepath.Join(work, "after"), filepath.Join(s.root, ".rollback-"+id)
	if e = os.Mkdir(old, 0700); e != nil {
		return nil, e
	}
	live := []string{filepath.Join(nodes, id), filepath.Join(nodes, id+".disabled"), filepath.Join(s.root, "python-overlay")}
	names := []string{"active", "disabled", "overlay"}
	for i, path := range live {
		if e = copyDir(path, filepath.Join(old, names[i])); e != nil {
			return nil, e
		}
	}
	active, disabled := filepath.Join(old, "active"), filepath.Join(old, "disabled")
	previous := version(active)
	if previous == "" {
		previous = version(disabled)
	}
	p := s.registry()[id]
	check := ""
	if action != "rollback" {
		if e = copyDir(filepath.Join(old, "overlay"), filepath.Join(next, "overlay")); e != nil {
			return nil, e
		}
	}
	switch action {
	case "install", "update":
		if p.ID == "" || requested != "" && requested != p.Ref {
			return nil, fs.ErrInvalid
		}
		check = p.Node
		e = stage(ctx, p, filepath.Join(next, "active"), filepath.Join(next, "overlay"))
	case "disable", "enable":
		src, key := active, "disabled"
		if action == "enable" {
			src, key = disabled, "active"
			check = p.Node
		}
		if _, e = os.Stat(src); e != nil {
			return nil, e
		}
		e = copyDir(src, filepath.Join(next, key))
	case "uninstall":
	case "rollback":
		if _, e = os.Stat(backup); e != nil {
			return nil, e
		}
		e = copyDir(backup, next)
	default:
		return nil, fs.ErrInvalid
	}
	if e != nil {
		return nil, e
	}
	apply := func(from string) error {
		for i, path := range live {
			if err := os.RemoveAll(path); err != nil {
				return err
			}
			if err := copyDir(filepath.Join(from, names[i]), path); err != nil {
				return err
			}
		}
		return nil
	}
	health, stop := context.WithTimeout(ctx, 90*time.Second)
	defer stop()
	if apply(next) != nil || !s.restartHealthy(health, check) {
		recovery, end := context.WithTimeout(context.Background(), 90*time.Second)
		defer end()
		if apply(old) != nil {
			_ = os.Rename(old, filepath.Join(s.root, filepath.Base(work)+"-recovery"))
		} else {
			s.restartHealthy(recovery, "")
		}
		return nil, fs.ErrInvalid
	}
	if e = os.RemoveAll(backup); e != nil {
		return nil, e
	}
	if e = os.Rename(old, backup); e != nil {
		return nil, e
	}
	return object{"ok": true, "action": action, "packageId": id, "previousVersion": previous, "version": version(live[0]), "restartRequired": true}, nil
}
