package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/hardwarecontrol"
	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
	"golang.org/x/sys/unix"
)

// sudo -ll with an exact command can return only a single command line,
// depending on sudo version and how several policy entries match it. Check
// both the noninteractive decision and the explicit NOPASSWD rule. Never
// run the privileged command to find out whether authorization works.
func probeRootCommand(ctx context.Context, command string, args ...string) bool {
	run := func(args ...string) (string, bool) {
		cmd := exec.CommandContext(ctx, "sudo", args...)
		cmd.Env = append(os.Environ(), "LC_ALL=C")
		result, err := cmd.Output()
		return string(result), err == nil
	}
	exact := strings.Join(append([]string{command}, args...), " ")
	output, ok := run(append([]string{"-n", "-k", "-ll", command}, args...)...)
	if !ok {
		return false
	}
	if unattendedRule(output, exact, true) {
		return true
	}
	output, ok = run("-n", "-k", "-ll")
	return ok && unattendedRule(output, exact, false)
}

func unattendedRule(output, exact string, matchedListing bool) bool {
	root, nopass, matched, listed, allowed, entries := false, false, false, false, false, 0
	finish := func() {
		// The invocation-specific listing may summarize the exact match with
		// Matched:. The unfiltered listing must explicitly name the command;
		// don't grant access based only on a wildcard or on sudo -l succeeding.
		if listed || (matchedListing && matched) {
			allowed = root && nopass
		}
	}
	for _, raw := range strings.Split(output, "\n") {
		line := strings.TrimSpace(raw)
		switch {
		case strings.HasPrefix(line, "Sudoers entry:"):
			finish()
			entries++
			root, nopass, matched, listed = false, false, false, false
		case line == "RunAsUsers: root" || line == "RunAsUsers: ALL":
			root = true
		case line == "Options: !authenticate":
			nopass = true
		case line == "Matched: "+exact:
			matched = true
		case line == exact:
			listed = true
		case line == "!"+exact:
			listed = true
			nopass = false
		}
	}
	finish()
	return entries > 0 && allowed
}

func probeRebeccaControl() (bool, error) {
	controller, err := configureController()
	if err != nil || os.Getenv("HARDWARE_CONTROL_ROLE") != "rebecca" {
		return false, errors.New("Rebecca controller configuration is unavailable")
	}
	config := controller.StrataConfig
	if info, err := os.Lstat(config); err != nil || !info.Mode().IsRegular() ||
		unix.Access(config, unix.R_OK|unix.W_OK) != nil || unix.Access(filepath.Dir(config), unix.W_OK|unix.X_OK) != nil {
		return false, errors.New("Strata configuration is not readable and writable by the engine daemon")
	}
	if _, ok := controller.Reserve(); !ok {
		return false, errors.New("Strata config has no valid --vram-reserve-mib")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	for _, unit := range []string{controller.StrataUnit, controller.TensorFoldUnit, controller.BasaltUnit} {
		result, err := commandRunner(ctx, 3*time.Second, controller.Endpoints.Systemctl, "--user", "show", "--property=LoadState", "--value", unit)
		if err != nil || result != "loaded" {
			return false, fmt.Errorf("required user unit %s is not loaded", unit)
		}
	}
	if _, err := commandRunner(ctx, 5*time.Second, controller.Endpoints.Docker, "inspect", "--type", "container", "--format", "{{.State.Status}}", controller.ComfyContainer); err != nil {
		return false, errors.New("existing ComfyUI container is unavailable to the engine daemon")
	}
	state, _ := commandRunner(ctx, 3*time.Second, controller.Endpoints.Systemctl, "show", "--property=LoadState", "--value", "breeze-tts.service")
	if state == "not-found" {
		return false, verifyRebeccaObservedMode(controller)
	}
	if state != "loaded" {
		return false, errors.New("could not determine whether Breeze is installed")
	}
	for _, verb := range []string{"start", "stop"} {
		if !probeRootCommand(ctx, controller.Endpoints.Systemctl, verb, "breeze-tts.service") {
			return false, fmt.Errorf("missing noninteractive permission to %s breeze-tts.service", verb)
		}
	}
	controller.ManageBreezeTTS = true
	return true, verifyRebeccaObservedMode(controller)
}

func verifyRebeccaObservedMode(controller *hardwarecontrol.Controller) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	observed, err := controller.Observed(ctx)
	if err == nil && observed.GetReady() && observed.GetClassification() == controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
		// The catalog decides: a mode that only exists in the modes file is
		// just as real as one compiled into the registry.
		if _, known := controller.ConfiguredCompatProfile(observed.GetModeId()); known {
			return nil
		}
	}
	return errors.New("current engine state does not match a ready Rebecca mode; no service was changed")
}

func runRebeccaProbeCLI() {
	breeze, err := probeRebeccaControl()
	if err != nil {
		log.Fatal(err)
	}
	if breeze {
		fmt.Println(1)
	} else {
		fmt.Println(0)
	}
}
