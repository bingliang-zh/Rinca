package fleetgateway

import (
	"context"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Exercise the actual PTY worker against the installed Pi, without a provider.
// The second process continues a different /tree path in the same session.
func TestWorkerResumesLikeNativePi(t *testing.T) {
	if _, err := exec.LookPath("pi"); err != nil {
		t.Skip("requires the native Pi SDK")
	}
	t.Setenv("PI_CODING_AGENT_DIR", t.TempDir())
	app, err := filepath.Abs("../../hub-fleet-gateway")
	if err != nil {
		t.Fatal(err)
	}
	cwd := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pi := func(file string) string {
		script := `import {installedPi} from './pi-path.mjs';
		const {SessionManager} = await installedPi();
		const [cwd, file] = process.argv.slice(1);
		const m = file ? SessionManager.open(file) : SessionManager.create(cwd);
		const user = content => m.appendMessage({role:'user', content, timestamp:Date.now()});
		if (!file) { user('original'); user('old path'); }
		else { m.branch(m.getEntries()[0].id); user('SSH continuation'); }
		console.log(m.getSessionFile());`
		cmd := exec.CommandContext(ctx, "node", "--input-type=module", "-e", script, cwd, file)
		cmd.Dir = app
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	file := pi("")
	worker := NewWorker(WorkerConfig{AppDir: app, Cwd: cwd, SessionFile: file}, PtyLauncher{})
	if err := worker.Start(ctx); err != nil {
		t.Fatal(err)
	}
	defer worker.StopAndWait()
	page, err := worker.Messages(nil)
	if err != nil || len(page.Messages) != 2 || page.Messages[1]["content"] != "old path" {
		t.Fatalf("initial page: %+v, %v", page, err)
	}
	changed := make(chan struct{}, 1)
	worker.OnEvent(func(event WorkerEvent) {
		if event.Type == "session_changed" {
			select {
			case changed <- struct{}{}:
			default:
			}
		}
	})
	pi(file)
	select {
	case <-changed:
	case <-time.After(10 * time.Second):
		t.Fatal("open Chat received no change after SSH continuation")
	}
	page, err = worker.Messages(nil)
	if err != nil || len(page.Messages) != 2 || page.Messages[1]["content"] != "SSH continuation" {
		t.Fatalf("resumed page: %+v, %v", page, err)
	}
}
