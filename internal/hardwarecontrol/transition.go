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
		config, readErr := os.ReadFile(c.StrataConfig)
		if readErr != nil {
			err = fail(CodeConfigMissing)
			break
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
		snapshot := &hostState{Config: config, ComfyUI: comfy, TensorFold: tensorFold, Basalt: basalt}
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

// transitionStrata moves Rebecca between exclusive inference and coexist mode.
// Order matters: exclusive mode stops ComfyUI before lowering the reserve so the
// inference server can load, and coexist mode raises the reserve before starting
// ComfyUI so neither workload is starved.
func (c *Controller) transitionStrata(ctx context.Context, mode Mode) error {
	if mode == ModeStrata || mode == ModeTensorFold || mode == ModeBasalt {
		if err := c.setBreeze(ctx, false); err != nil {
			return err
		}
	}
	switch mode {
	case ModeStrata:
		if err := c.stopTensorFold(ctx); err != nil {
			return err
		}
		if err := c.stopBasalt(ctx); err != nil {
			return err
		}
		if _, err := c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer); err != nil {
			// A container that is already stopped is not an error here.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			running, err := c.containerRunning(ctx)
			return err == nil && !running
		}, CodeComfyStopTimeout); err != nil {
			return err
		}
		if err := c.writeReserve(StrataExclusiveReserveMiB); err != nil {
			return err
		}
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "restart", c.StrataUnit); err != nil {
			return err
		}
		if err := waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady); err != nil {
			return err
		}
		if err := c.switchLegacyCompat(ctx, "strata"); err != nil {
			return err
		}
	case ModeBasaltComfyUI:
		// Basalt owns a fixed memory budget from its own config, which this
		// transition deliberately never rewrites: the coexisting workloads fit
		// in what the current configuration already leaves free. Strata is
		// stopped first because the two engines share the upstream port, and
		// Basalt loads before ComfyUI so the engine never competes with a
		// container that is already holding memory.
		if err := c.stopTensorFold(ctx); err != nil {
			return err
		}
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit); err != nil {
			// Strata may already be inactive when Basalt owns the card.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			active, err := c.active(ctx, c.StrataUnit)
			return err == nil && !active
		}, CodeServiceNotReady); err != nil {
			return err
		}
		if active, err := c.active(ctx, c.basaltUnit()); err != nil {
			return err
		} else if !active {
			if _, err := c.run(ctx, 90*time.Second, c.endpoints().Systemctl, "--user", "start", c.basaltUnit()); err != nil {
				return err
			}
		}
		if err := waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady); err != nil {
			return err
		}
		if err := c.switchLegacyCompat(ctx, "basalt"); err != nil {
			return err
		}
		if _, err := c.run(ctx, 90*time.Second, c.endpoints().Docker, "start", c.ComfyContainer); err != nil {
			return err
		}
		if err := waitFor(ctx, 120*time.Second, func() bool {
			running, err := c.containerRunning(ctx)
			return err == nil && running
		}, CodeComfyStartTimed); err != nil {
			return err
		}
		if err := c.setBreeze(ctx, true); err != nil {
			return err
		}
	case ModeTensorFold:
		if _, err := c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer); err != nil {
			// A container that is already stopped is not an error here.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			running, err := c.containerRunning(ctx)
			return err == nil && !running
		}, CodeComfyStopTimeout); err != nil {
			return err
		}
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit); err != nil {
			// Strata may already be inactive when TensorFold owns the card.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			active, err := c.active(ctx, c.StrataUnit)
			return err == nil && !active
		}, CodeServiceNotReady); err != nil {
			return err
		}
		if err := c.stopBasalt(ctx); err != nil {
			return err
		}
		// Preparation can download the image and checkpoint; keep it out of
		// the oneshot service start so systemd start uses its default bound.
		if _, err := c.run(ctx, TensorFoldPrepareTimeout, c.tensorFoldPrepareCommand()); err != nil {
			return err
		}
		if _, err := c.run(ctx, TensorFoldStartTimeout, c.endpoints().Systemctl, "--user", "start", c.tensorFoldUnit()); err != nil {
			return err
		}
		if err := waitFor(ctx, TensorFoldReadyTimeout, func() bool {
			return c.tensorFoldReady(ctx)
		}, CodeServiceNotReady); err != nil {
			return err
		}
		if err := c.switchLegacyCompat(ctx, "tensorfold-qwen38"); err != nil {
			return err
		}
	case ModeBasalt:
		if _, err := c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer); err != nil {
			// A container that is already stopped is not an error here.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			running, err := c.containerRunning(ctx)
			return err == nil && !running
		}, CodeComfyStopTimeout); err != nil {
			return err
		}
		if err := c.stopTensorFold(ctx); err != nil {
			return err
		}
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit); err != nil {
			// Strata may already be inactive when Basalt owns the card.
			_ = err
		}
		if err := waitFor(ctx, 90*time.Second, func() bool {
			active, err := c.active(ctx, c.StrataUnit)
			return err == nil && !active
		}, CodeServiceNotReady); err != nil {
			return err
		}
		if _, err := c.run(ctx, 90*time.Second, c.endpoints().Systemctl, "--user", "start", c.basaltUnit()); err != nil {
			return err
		}
		if err := waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady); err != nil {
			return err
		}
		if err := c.switchLegacyCompat(ctx, "basalt"); err != nil {
			return err
		}
	default:
		return fail(CodeModeInvalid)
	}
	observed, err := c.Observed(ctx)
	if err != nil {
		return err
	}
	if observed.GetModeId() != string(mode) {
		return fail(CodeVerification)
	}
	return c.notifyMergedCompat(mode)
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
	temporary := c.StrataConfig + ".rollback"
	if err := os.WriteFile(temporary, previous.Config, mode); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Chmod(temporary, mode); err != nil {
		return fail(CodeCommandFailed)
	}
	if err := os.Rename(temporary, c.StrataConfig); err != nil {
		return fail(CodeCommandFailed)
	}
	if previous.BreezeTTS != nil {
		return c.restoreRebeccaProfile(ctx, previous)
	}
	// A rollback must not fail because the restarted server is slow; operators
	// recover the host, and the record already says the switch failed.
	if previous.Basalt {
		_, _ = c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit)
		_, _ = c.run(ctx, 90*time.Second, c.endpoints().Systemctl, "--user", "start", c.basaltUnit())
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
