package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Managed installs activate through the same service identifiers as the
// connectors. An unpacked or custom-home Gateway remains manually managed.
func managedUpgradeService(state *State) upgradeService {
	home, err := os.UserHomeDir()
	if err != nil || filepath.Clean(state.Home) != filepath.Join(home, ".hub-fleet-gateway") {
		return upgradeService{}
	}
	var stop, start, status []string
	var running func(string) bool
	switch runtime.GOOS {
	case "linux":
		config, err := os.UserConfigDir()
		if err != nil || !upgradeServiceFile(filepath.Join(config, "systemd", "user", "hub-fleet-gateway.service")) {
			return upgradeService{}
		}
		stop = []string{"systemctl", "--user", "stop", "hub-fleet-gateway.service"}
		start = []string{"systemctl", "--user", "start", "hub-fleet-gateway.service"}
		status = []string{"systemctl", "--user", "is-active", "hub-fleet-gateway.service"}
		running = func(out string) bool { return strings.TrimSpace(out) == "active" }
	case "darwin":
		const label = "com.ai-proxy-hub.fleet-gateway"
		plist := filepath.Join(home, "Library", "LaunchAgents", label+".plist")
		if !upgradeServiceFile(plist) {
			return upgradeService{}
		}
		domain := fmt.Sprintf("gui/%d", os.Getuid())
		service := domain + "/" + label
		stop = []string{"launchctl", "bootout", service}
		start = []string{"launchctl", "bootstrap", domain, plist}
		status = []string{"launchctl", "print", service}
		running = func(out string) bool { return strings.Contains(out, "state = running") }
	case "windows":
		const task = `$ErrorActionPreference='Stop'; $name='HubFleetGateway-'+[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; `
		ps := func(script string) []string {
			return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command", task + script}
		}
		status = ps(`(Get-ScheduledTask -TaskName $name).State.ToString()`)
		if _, err := upgradeServiceCommand(status); err != nil {
			return upgradeService{}
		}
		stop = ps(`if ((Get-ScheduledTask -TaskName $name).State -eq 'Running') { Stop-ScheduledTask -TaskName $name; for ($i=0; $i -lt 20 -and (Get-ScheduledTask -TaskName $name).State -eq 'Running'; $i++) { Start-Sleep -Milliseconds 250 }; if ((Get-ScheduledTask -TaskName $name).State -eq 'Running') { throw 'Gateway task did not stop' } }`)
		start = ps(`Start-ScheduledTask -TaskName $name`)
		running = func(out string) bool { return strings.TrimSpace(out) == "Running" }
	default:
		return upgradeService{}
	}
	return upgradeService{waitForHub: true, stop: func() error {
		if runtime.GOOS == "darwin" {
			if _, err := upgradeServiceCommand(status); err != nil {
				return nil
			}
		}
		_, err := upgradeServiceCommand(stop)
		return err
	}, start: func() error {
		if _, err := upgradeServiceCommand(start); err != nil {
			return err
		}
		// Require consecutive samples rather than accepting a process that
		// exits immediately after the service manager first marks it running.
		stable := 0
		for attempt := 0; attempt < 10; attempt++ {
			time.Sleep(time.Second)
			out, err := upgradeServiceCommand(status)
			if err == nil && running(out) {
				stable++
				if stable == 3 {
					return nil
				}
			} else {
				stable = 0
			}
		}
		return fmt.Errorf("Gateway service did not stay running")
	}}
}

// The stopped service cannot leave a stale acknowledgment. The new process
// confirms only the configured pairing whose bootstrap origin supplied the
// release, and only after establishing its device connection.
func activateUpgrade(lock, origin string, service upgradeService) error {
	if !service.waitForHub {
		return service.start()
	}
	request := filepath.Join(lock, "waiting-for-hub")
	connected := filepath.Join(lock, "hub-connected")
	if err := os.WriteFile(request, []byte(origin), 0o600); err != nil {
		return err
	}
	defer os.Remove(request)
	defer os.Remove(connected)
	if err := service.start(); err != nil {
		return err
	}
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if upgradeServiceFile(connected) {
			return nil
		}
		time.Sleep(200 * time.Millisecond)
	}
	return fmt.Errorf("Gateway did not reconnect to the Hub it upgraded from")
}

func upgradeConnectionSignal(home, origin string) func() {
	lock := filepath.Join(home, "upgrade.lock")
	request := filepath.Join(lock, "waiting-for-hub")
	if expected, err := os.ReadFile(request); err != nil || string(expected) != origin {
		return nil
	}
	return func() { _ = os.Rename(request, filepath.Join(lock, "hub-connected")) }
}

func upgradeServiceFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func upgradeServiceCommand(args []string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, args[0], args[1:]...).CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%s service command: %w", args[0], err)
	}
	return string(out), nil
}
