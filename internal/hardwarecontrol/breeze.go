package hardwarecontrol

import (
	"context"
	"log"
	"time"

	controlv1 "github.com/bingliangWithBots/ai-proxy-hub/proto/gen/hub/hardware/control/v1"
)

const breezeUnit = "breeze-tts.service"

func (c *Controller) breezeState(ctx context.Context) (string, error) {
	state, err := c.run(ctx, 10*time.Second, c.endpoints().Systemctl, "show", "-p", "ActiveState", "--value", breezeUnit)
	if err != nil || state == "" {
		return "", fail(CodeCommandFailed)
	}
	return state, nil
}

func breezeMatches(state string, running bool) bool {
	if running {
		return state == "active"
	}
	return state == "inactive" || state == "failed"
}

// modeWantsBreeze reports whether the mode's verified state includes managed
// Breeze TTS: the hybrid runs it alongside the engine.
func modeWantsBreeze(mode string) bool {
	return mode == string(ModeBasaltComfyUI)
}

// The only privileged commands here are start and stop of the fixed system unit.
func (c *Controller) setBreeze(ctx context.Context, running bool) error {
	if !c.ManageBreezeTTS {
		return nil
	}
	state, err := c.breezeState(ctx)
	if err != nil || breezeMatches(state, running) {
		return err
	}
	verb := "stop"
	if running {
		verb = "start"
	}
	if _, err := c.run(ctx, 120*time.Second, "/usr/bin/sudo", "-n", c.endpoints().Systemctl, verb, breezeUnit); err != nil {
		log.Printf("Breeze TTS: systemd %s failed", verb)
		return fail(CodeCommandFailed)
	}
	return waitFor(ctx, 20*time.Second, func() bool {
		state, err := c.breezeState(ctx)
		return err == nil && breezeMatches(state, running)
	}, CodeServiceNotReady)
}

// ReconcileBreezeOnStartup waits for a known engine profile rather than starting
// TTS merely because the agent itself has started. Mode changes own the same lock.
func (c *Controller) ReconcileBreezeOnStartup(ctx context.Context) {
	if !c.ManageBreezeTTS {
		return
	}
	err := waitFor(ctx, TensorFoldReadyTimeout, func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.LoadOperation().Pending() {
			return false
		}
		observed, err := c.observedStrata(ctx)
		if err != nil || observed.GetClassification() != controlv1.ModeClassification_MODE_CLASSIFICATION_SINGLE_PROFILE {
			return false
		}
		if err := c.setBreeze(ctx, modeWantsBreeze(observed.GetModeId())); err != nil {
			log.Printf("Breeze TTS: startup reconciliation failed: %s", CodeOf(err))
		}
		return true
	}, CodeServiceNotReady)
	if err != nil && ctx.Err() == nil {
		log.Print("Breeze TTS: no verified profile at startup; leaving the unit unchanged")
	}
}

// restoreRebeccaProfile brings back the prior engine before restoring TTS. A
// failed rollback is reported rather than starting TTS alongside the wrong engine.
func (c *Controller) restoreRebeccaProfile(ctx context.Context, previous *hostState) error {
	// The Basalt hybrid keeps Basalt's untouched configuration instead of a
	// coexistence reserve, so the previous engine decides.
	restoreBreeze := *previous.BreezeTTS && previous.ComfyUI && !previous.TensorFold && previous.Basalt
	if !restoreBreeze {
		if err := c.setBreeze(ctx, false); err != nil {
			return err
		}
	}
	engine := "strata"
	if previous.Basalt {
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit); err != nil {
			return err
		}
		if !previous.ComfyUI {
			if _, err := c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer); err != nil {
				return err
			}
		}
		if _, err := c.run(ctx, 90*time.Second, c.endpoints().Systemctl, "--user", "start", c.basaltUnit()); err != nil {
			return err
		}
		if err := waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady); err != nil {
			return err
		}
		engine = "basalt"
	} else if previous.TensorFold {
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "stop", c.StrataUnit); err != nil {
			return err
		}
		if !previous.ComfyUI {
			if _, err := c.run(ctx, 45*time.Second, c.endpoints().Docker, "stop", "--time", "20", c.ComfyContainer); err != nil {
				return err
			}
		}
		if _, err := c.run(ctx, TensorFoldStartTimeout, c.endpoints().Systemctl, "--user", "start", c.tensorFoldUnit()); err != nil {
			return err
		}
		if err := waitFor(ctx, TensorFoldReadyTimeout, func() bool { return c.tensorFoldReady(ctx) }, CodeServiceNotReady); err != nil {
			return err
		}
		engine = "tensorfold-qwen38"
	} else {
		if _, err := c.run(ctx, 60*time.Second, c.endpoints().Systemctl, "--user", "restart", c.StrataUnit); err != nil {
			return err
		}
		if err := waitFor(ctx, StrataReadyTimeout, func() bool { return c.strataReady(ctx) }, CodeStrataNotReady); err != nil {
			return err
		}
	}
	if err := c.notifyCompat(ctx, engine); err != nil {
		return err
	}
	if running, err := c.containerRunning(ctx); err != nil {
		return err
	} else if running != previous.ComfyUI {
		args := []string{"start", c.ComfyContainer}
		if !previous.ComfyUI {
			args = []string{"stop", "--time", "20", c.ComfyContainer}
		}
		if _, err := c.run(ctx, 90*time.Second, append([]string{c.endpoints().Docker}, args...)...); err != nil {
			return err
		}
	}
	return c.setBreeze(ctx, restoreBreeze)
}
