package fleetgateway

import (
	"os/exec"
	"path/filepath"
	"testing"
)

// Exercise the production sidecar and the same session assembly used by the
// daemon. No injected catalog, user configuration or model provider.
func TestInstalledPiCommandCatalog(t *testing.T) {
	if _, err := exec.LookPath("pi"); err != nil {
		t.Skip("requires the native Pi SDK")
	}
	t.Setenv("PI_CODING_AGENT_DIR", t.TempDir())
	app, err := filepath.Abs("../../hub-fleet-gateway")
	if err != nil {
		t.Fatal(err)
	}
	ops := NewOps(OpsOptions{NewWorker: func(cwd, file string) (PiWorker, error) {
		return NewWorker(WorkerConfig{AppDir: app, Cwd: cwd, SessionFile: file}, PtyLauncher{}), nil
	}})
	item, err := ops.openWorker(t.TempDir(), "", true)
	if err != nil {
		t.Fatal(err)
	}
	defer item.worker.StopAndWait()
	ops.discoverCommands(item)
	builtins := map[string]bool{}
	for _, command := range item.commandCatalog() {
		if command["source"] == "builtin" && command["status"] == "ready" {
			builtins[stringField(command, "name")] = true
		}
	}
	if !builtins["model"] || !builtins["login"] || builtins["debug"] {
		t.Fatalf("unexpected Pi built-ins: %v", builtins)
	}
}
