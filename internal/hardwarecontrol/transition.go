package hardwarecontrol

import (
	"context"
	"os"
	"time"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

// StrataReadyTimeout bounds how long the inference server may take to reload
// after a reserve change. Tests shorten it.
var StrataReadyTimeout = 900 * time.Second

// waitFor polls until predicate succeeds or the deadline passes.
func waitFor(ctx context.Context, timeout time.Duration, predicate func() bool, code string) error {
	deadline := time.Now().Add(timeout)
	for {
		if predicate() {
			return nil
		}
		if !time.Now().Add(WaitPollInterval).Before(deadline) {
			return fail(code)
		}
		select {
		case <-ctx.Done():
			return fail(code)
		case <-time.After(WaitPollInterval):
		}
	}
}

// finish applies one switch and records the outcome, rolling back the host when
// the switch fails so a failed request never leaves the machine unusable.
func (c *Controller) finish(operation *Operation, mode Mode) {
	ctx := context.Background()
	previous := (*hostState)(nil)
	rollbackFailed := false

	operation.Phase = "applying"
	_ = c.saveOperation(operation)

	var err error
	switch c.Role {
	case controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA:
		// Config files are snapshotted when present and restored when
		// captured: a host that never had one (the modes file owns the facts,
		// the engine describes itself) still switches.
		config, readErr := os.ReadFile(c.StrataConfig)
		if readErr != nil && !os.IsNotExist(readErr) {
			err = fail(CodeConfigMissing)
			break
		}
		if readErr != nil {
			config = nil
		}
		comfy, comfyErr := c.containerRunning(ctx)
		if comfyErr != nil {
			err = comfyErr
			break
		}
		tensorFold, tensorFoldErr := c.active(ctx, c.tensorFoldUnit())
		if tensorFoldErr != nil {
			err = tensorFoldErr
			break
		}
		basalt, basaltErr := c.active(ctx, c.basaltUnit())
		if basaltErr != nil {
			err = basaltErr
			break
		}
		// The Basalt config is snapshotted with the rest of the host: the pack
		// modes rewrite it, so a rollback must put back the pack that ran.
		// A host without one tolerates the absence; the jq rewrite step fails
		// loudly if the file is genuinely needed and missing.
		basaltConfig, basaltConfigErr := os.ReadFile(c.basaltConfig())
		if basaltConfigErr != nil && !os.IsNotExist(basaltConfigErr) {
			err = fail(CodeConfigMissing)
			break
		}
		if basaltConfigErr != nil {
			basaltConfig = nil
		}
		snapshot := &hostState{Config: config, BasaltConfig: basaltConfig, ComfyUI: comfy, TensorFold: tensorFold, Basalt: basalt}
		if c.ManageBreezeTTS {
			state, stateErr := c.breezeState(ctx)
			if stateErr != nil {
				err = stateErr
				break
			}
			running := !breezeMatches(state, false)
			snapshot.BreezeTTS = &running
		}
		if err = c.saveBackup(snapshot); err != nil {
			break
		}
		previous = snapshot
		err = c.transitionStrata(ctx, mode)
	case controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD:
		err = c.transitionSpark(ctx, mode)
	default:
		err = fail(CodeRoleInvalid)
	}

	if err == nil {
		operation.State = "complete"
		operation.Phase = "verified"
		operation.ErrorCode = nil
	} else {
		operation.Phase = "rolling-back"
		_ = c.saveOperation(operation)
		if previous != nil {
			if rollbackErr := c.rollbackStrata(ctx, previous); rollbackErr != nil {
				rollbackFailed = true
			}
		} else if c.Role == controlv1.ControllerRole_CONTROLLER_ROLE_SPARK_HEAD {
			if rollbackErr := c.rollbackSpark(ctx, mode); rollbackErr != nil {
				rollbackFailed = true
			}
		}
		code := CodeOf(err)
		operation.State = "failed"
		if rollbackFailed {
			operation.Phase = "rollback-failed"
			rollbackCode := CodeRollbackFailed
			operation.ErrorCode = &rollbackCode
		} else {
			operation.Phase = "failed"
			operation.ErrorCode = &code
		}
	}
	finished := nowMillis()
	operation.FinishedAt = &finished
	_ = c.saveOperation(operation)
	if c.Role == controlv1.ControllerRole_CONTROLLER_ROLE_REBECCA {
		c.clearBackup()
	}
}

// stopTensorFold ends an active TensorFold profile before Strata takes the
// card. A unit that is already inactive is not an error.
func (c *Controller) stopTensorFold(ctx context.Context) error {
	if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.tensorFoldUnit()); err != nil {
		// systemd returns success for an inactive unit, but a missing unit is a
		// real deployment error and is left to the caller.
		_ = err
	}
	return waitFor(ctx, 90*time.Second, func() bool {
		active, err := c.active(ctx, c.tensorFoldUnit())
		return err == nil && !active
	}, CodeServiceNotReady)
}

// stopBasalt ends an active Basalt profile before another engine takes the
// card. Basalt shares Strata's upstream port, so a leftover unit would hold
// both. A unit that is already inactive is not an error.
func (c *Controller) stopBasalt(ctx context.Context) error {
	if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.basaltUnit()); err != nil {
		_ = err
	}
	return waitFor(ctx, 90*time.Second, func() bool {
		active, err := c.active(ctx, c.basaltUnit())
		return err == nil && !active
	}, CodeServiceNotReady)
}

// transitionStrata moves Rebecca between the profiles its modes file lists.
// The switch runs the outgoing mode's stop steps (best effort: a rival that
// was already down is not an error) and then the incoming mode's start steps,
// where the first failure aborts into the snapshot rollback. The steps are
// shell lines from the modes file, so reshaping a mode is a file edit; the
// only code-side behavior is the readiness probe and the Breeze coordination,
// both driven by the mode's hybrid flag and probe name.
func (c *Controller) transitionStrata(ctx context.Context, mode Mode) error {
	spec, ok := c.configuredMode(mode)
	if !ok {
		return fail(CodeModeInvalid)
	}
	if !spec.Hybrid {
		if err := c.setBreeze(ctx, false); err != nil {
			return err
		}
	}
	if err := c.runSteps(ctx, spec.Stop, true); err != nil {
		return err
	}
	if err := c.runSteps(ctx, spec.Start, false); err != nil {
		return err
	}
	if err := c.awaitReady(ctx, spec.ReadyProbe); err != nil {
		return err
	}
	if spec.Hybrid {
		if err := c.setBreeze(ctx, true); err != nil {
			return err
		}
	}
	observed, err := c.Observed(ctx)
	if err != nil {
		return err
	}
	if observed.GetModeId() != string(mode) {
		return fail(CodeVerification)
	}
	return c.notifyCompat(ctx, spec.CompatProfile)
}

// runSteps executes one step list through sh -c. Stop steps are best effort
// (each already spells its tolerance with || true); a failed start step
// aborts the switch into the rollback. Every step is bounded: the step's own
// timeoutSeconds when it names one, DefaultStepTimeout otherwise.
func (c *Controller) runSteps(ctx context.Context, steps []Step, bestEffort bool) error {
	for _, step := range steps {
		timeout := DefaultStepTimeout
		if step.TimeoutSeconds > 0 {
			timeout = time.Duration(step.TimeoutSeconds) * time.Second
		}
		if _, err := c.run(ctx, timeout, "sh", "-c", step.Cmd); err != nil {
			if bestEffort {
				continue
			}
			return err
		}
	}
	return nil
}

// awaitReady polls the health endpoint the mode's probe names. The Basalt and
// Strata engines share the upstream port and the health shape, so both use
// the inference probe; TensorFold has its own.
func (c *Controller) awaitReady(ctx context.Context, probe string) error {
	switch probe {
	case "inference":
		return waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady)
	case "tensorfold":
		return waitFor(ctx, TensorFoldReadyTimeout, func() bool {
			return c.tensorFoldReady(ctx)
		}, CodeServiceNotReady)
	default:
		// A mode with no probe is trusted to its steps; the Observed
		// verification below still gates the record.
		return nil
	}
}

// disableSparkRival retires the profile being replaced and waits until systemd
// reports it inactive before the incoming profile starts. Releasing the other
// profile frees more than 100 GiB per node, which the incoming profile's
// preflight demands, and systemd orders a Conflicts= stop and an explicit
// start as independent jobs: without this wait the start can run while the
// other unit is still stopping and fail that preflight.
//
// The stop is spelled `disable --now` rather than `stop` because a switch also
// chooses which profile a reboot comes back with. `Conflicts=` stops the other
// unit but never clears its enablement, so without the disable a host that was
// switched from the unit enabled at boot returns to that unit after a restart,
// silently discarding the mode the operator selected.
func (c *Controller) disableSparkRival(ctx context.Context, name string) error {
	for _, rival := range OtherSparkProfiles(name) {
		rivalUnit, ok := SparkUnits[rival]
		if !ok {
			return fail(CodeModeInvalid)
		}
		if _, err := c.run(ctx, SparkStopTimeout, "sudo", "-n", c.endpoints().Systemctl, "disable", "--now", rivalUnit); err != nil {
			return err
		}
		unit := rivalUnit
		if err := waitFor(ctx, SparkStopTimeout, func() bool {
			active, err := c.active(ctx, unit)
			return err == nil && !active
		}, CodeProfileStopTimeout); err != nil {
			return err
		}
	}
	return nil
}

// transitionSpark moves the host to one profile. Enablement travels with the
// switch: exactly one of the two mutually exclusive units stays enabled, which
// is the host's whole record of the operator's choice. Observed mode is read
// from active state, not from enablement, so starting a unit by hand stays
// visible as a temporary deviation and needs no reconciliation here.
func (c *Controller) transitionSpark(ctx context.Context, mode Mode) error {
	name := string(mode)
	unit, ok := SparkUnits[name]
	if !ok {
		return fail(CodeModeInvalid)
	}
	timeout := SparkTimeouts[name]
	if err := c.disableSparkRival(ctx, name); err != nil {
		return err
	}
	if _, err := c.run(ctx, timeout+30*time.Second, "sudo", "-n", c.endpoints().Systemctl, "enable", "--now", unit); err != nil {
		return err
	}
	if err := waitFor(ctx, timeout, func() bool {
		active, err := c.active(ctx, unit)
		return err == nil && active
	}, CodeServiceNotReady); err != nil {
		return err
	}
	observed, err := c.observedSpark(ctx)
	if err != nil {
		return err
	}
	if observed.GetModeId() != string(mode) || !observed.GetReady() {
		return fail(CodeSparkVerify)
	}
	return c.notifyMergedCompat(mode)
}

func (c *Controller) notifyMergedCompat(mode Mode) error {
	if c.CompatProfileNotifier == nil {
		return nil
	}
	profile, ok := CompatProfileOf(string(mode))
	if !ok || c.CompatProfileNotifier(profile) != nil {
		return fail(CodeVerification)
	}
	return nil
}

// rollbackStrata restores the configuration and container state captured before
// a switch, then restarts the inference server so it reads the restored file.
func (c *Controller) rollbackStrata(ctx context.Context, previous *hostState) error {
	if !previous.TensorFold {
		// A failed TensorFold start must not keep holding the GPU after rollback.
		if err := c.stopTensorFold(ctx); err != nil && previous.BreezeTTS != nil {
			return err
		}
	}
	if !previous.Basalt {
		// A failed Basalt start must not keep holding the port and the GPU.
		if err := c.stopBasalt(ctx); err != nil && previous.BreezeTTS != nil {
			return err
		}
	}
	info, err := os.Stat(c.StrataConfig)
	mode := os.FileMode(0o644)
	if err == nil {
		mode = info.Mode().Perm()
	}
	tempFile := c.StrataConfig + ".rollback"
	if err := os.WriteFile(tempFile, previous.Config, mode); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Chmod(tempFile, mode); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Rename(tempFile, c.StrataConfig); err != nil {
		return fail(CodeCommandFailed)
	}
	if len(previous.BasaltConfig) > 0 {
		binfo, berr := os.Stat(c.basaltConfig())
		bmode := os.FileMode(0o644)
		if berr == nil {
			bmode = binfo.Mode().Perm()
		}
		btemporary := c.basaltConfig() + ".rollback"
		if err := os.WriteFile(btemporary, previous.BasaltConfig, bmode); err != nil {
			return fail(CodeCommandFailed)
		}
		if err := os.Chmod(btemporary, bmode); err != nil {
			return fail(CodeCommandFailed)
		}
		if err := os.Rename(btemporary, c.basaltConfig()); err != nil {
			return fail(CodeCommandFailed)
		}
	}
	if previous.BreezeTTS != nil {
		return c.restoreRebeccaProfile(ctx, previous)
	}
	// A rollback must not fail because the restarted server is slow; operators
	// recover the host, and the record already says the switch failed.
	if previous.Basalt {
		_, _ = c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit)
		// The restored config may name a different pack than the running
		// engine loaded, so the restart is unconditional.
		_, _ = c.run(ctx, 90*time.Second, c.endpoints().Systemctl, "--user", "restart", c.basaltUnit())
		if err := c.switchLegacyCompat(ctx, "basalt"); err != nil {
			_ = err
		}
		return nil
	}
	_, _ = c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "restart", c.StrataUnit)
	if previous.ComfyUI {
		_, _ = c.run(ctx, 90*time.Second, c.endpoints().Docker, "start", c.ComfyContainer)
		return nil
	}
	_, _ = c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer)
	return nil
}

// rollbackSpark returns the enablement a failed switch took away. Only the
// enablement is restored: restarting the retired profile would mean a second
// engine start, and the memory the failed profile holds has not been released
// yet. If even the enable fails, both profiles are left unselected and the
// record already says the switch failed; a person recovers the host.
func (c *Controller) rollbackSpark(ctx context.Context, mode Mode) error {
	for _, rival := range OtherSparkProfiles(string(mode)) {
		rivalUnit, ok := SparkUnits[rival]
		if !ok {
			return fail(CodeModeInvalid)
		}
		if _, err := c.run(ctx, SparkStopTimeout, "sudo", "-n", c.endpoints().Systemctl, "enable", rivalUnit); err != nil {
			return err
		}
	}
	return nil
}
