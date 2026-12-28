// Command hub-fleet-gateway is the device-side Pi fleet gateway (spec 63):
// one Go program that speaks the Hub device protocol and drives the unchanged
// Node Pi worker sidecar. Node remains a prerequisite for Pi itself, not for
// the gateway.
//
//	 hub-fleet-gateway enroll <hub-url>   redeem a one-time enrollment code
//	 hub-fleet-gateway run                serve every configured Hub pairing
//	 hub-fleet-gateway upgrade            fetch and apply the published release
//
// State lives under ~/.hub-fleet-gateway (or HUB_FLEET_GATEWAY_HOME): the
// operator configuration, the per-Hub device credentials, and each pairing's
// embedded tailnet node. No part of this program uses the host's Tailscale
// client, and no part of it needs a Node runtime except the Pi worker sidecar
// it launches.

package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const usage = `Usage: hub-fleet-gateway <command> [arguments]

Commands:
  enroll <hub-url>   Redeem a one-time enrollment token (piped on stdin) with
                     that Hub and store its device credential.
  unenroll           Request removal from every paired Hub (used by uninstall).
  run                Connect every configured Hub, serve its Pi session
                     requests, and keep Pi workers and Hub connections alive.
  upgrade            Fetch the Gateway release the Hub publishes and swap it in
                     atomically (--origin <hub-url> selects the Hub).

State directory: $HUB_FLEET_GATEWAY_HOME, else ~/.hub-fleet-gateway.`

var entrypoint = run

func main() {
	if err := entrypoint(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "hub-fleet-gateway:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) == 0 {
		fmt.Println(usage)
		return nil
	}
	command, rest := args[0], args[1:]
	switch command {
	case "-h", "--help", "help":
		fmt.Println(usage)
		return nil
	case "enroll", "unenroll", "run", "upgrade":
	default:
		return fmt.Errorf("unknown command %q\n\n%s", command, usage)
	}
	state, err := NewState(gatewayHome())
	if err != nil {
		return err
	}
	switch command {
	case "enroll":
		return enrollCLI(state, rest)
	case "unenroll":
		return unenrollCLI(state, rest)
	case "run":
		return runCLI(state, rest)
	default:
		return upgradeCLI(state, rest)
	}
}

// gatewayHome is the Gateway state directory: HUB_FLEET_GATEWAY_HOME when set,
// otherwise ~/.hub-fleet-gateway.
func gatewayHome() string {
	if value := strings.TrimSpace(os.Getenv("HUB_FLEET_GATEWAY_HOME")); value != "" {
		return value
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".", ".hub-fleet-gateway")
	}
	return filepath.Join(home, ".hub-fleet-gateway")
}

// probeWritable proves the destination accepts writes before a one-time
// credential is consumed.
func probeWritable(dir string) error {
	temporary, err := os.CreateTemp(dir, ".hub-fleet-gateway-probe-*")
	if err != nil {
		return err
	}
	name := temporary.Name()
	_ = temporary.Close()
	if err := os.Remove(name); err != nil {
		return err
	}
	return nil
}

var errNoHubConfigured = errors.New("no Hub is configured; run hub-fleet-gateway enroll <hub-url> first")
