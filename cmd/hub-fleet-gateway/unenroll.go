package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"time"
)

func unenrollCLI(state *State, args []string) error {
	if len(args) != 0 {
		return errors.New("usage: hub-fleet-gateway unenroll")
	}
	pairings, err := state.LoadPairings()
	if err != nil {
		return err
	}
	hubs := make([]string, 0, len(pairings))
	for hub := range pairings {
		hubs = append(hubs, hub)
	}
	sort.Strings(hubs)
	var failures []error
	for _, hub := range hubs {
		// Open and close each pairing separately so its local node state is
		// released before the installer removes the Gateway directory.
		node := newStateNode(state)
		ctx, cancel := context.WithTimeout(context.Background(), tailnetJoinTimeout+25*time.Second)
		status, err := unenrollPairing(ctx, hub, pairings[hub], node)
		cancel()
		node.Close()
		line, failed := describeUnenroll(hub, status, err)
		if line != "" {
			fmt.Println(line)
		}
		if failed {
			failures = append(failures, errors.New(line))
		}
	}
	return errors.Join(failures...)
}

// describeUnenroll turns one Hub's removal reply into the operator line and
// whether local uninstall should warn. A confirmed removal (204) or an already
// retired device (401) clears the pairing; a pending removal (503) is the Hub
// queueing the job, so local uninstall still proceeds; anything else is an
// unconfirmed removal the operator must finish in Fleet → Devices.
func describeUnenroll(hub string, status int, err error) (string, bool) {
	switch {
	case err != nil:
		return fmt.Sprintf("could not confirm removal from %s; check Fleet \u2192 Devices on that Hub", hub), true
	case status == http.StatusNoContent:
		return fmt.Sprintf("Unregistered from %s.", hub), false
	case status == http.StatusUnauthorized:
		return fmt.Sprintf("Already unregistered from %s.", hub), false
	case status == http.StatusServiceUnavailable:
		return fmt.Sprintf("Removal pending on %s; the Hub will retry a queued removal. Check Fleet \u2192 Devices.", hub), false
	default:
		return fmt.Sprintf("could not confirm removal from %s (HTTP %d); check Fleet \u2192 Devices on that Hub", hub, status), true
	}
}

// pairingDeviceTransport is the slice of the embedded-node service unenroll
// needs: a route to the pairing's Hub device surface through its own node.
type pairingDeviceTransport interface {
	DeviceTransport(context.Context, *Pairing) (http.RoundTripper, error)
}

// unenrollPairing asks one Hub to remove this device. On an auth-on (managed)
// pairing the request must reach the persisted dial address through the
// pairing's own tailnet node — never the plain bootstrap URL, which the Hub's
// device surface rejects (spec 63). It returns the HTTP status, or an error
// when the Hub was unreachable.
func unenrollPairing(ctx context.Context, hub string, pairing *Pairing, node pairingDeviceTransport) (int, error) {
	client := &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if pairing.managed() {
		routeCtx, cancel := context.WithTimeout(ctx, tailnetJoinTimeout)
		defer cancel()
		transport, err := node.DeviceTransport(routeCtx, pairing)
		if err != nil || transport == nil {
			return 0, errors.New("no tailnet route for the pairing")
		}
		client.Transport = transport
		defer client.CloseIdleConnections()
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, pairing.deviceURL(hub)+"/api/fleet/device/unenroll", nil)
	if err != nil {
		return 0, err
	}
	request.Header.Set("Authorization", "Bearer "+pairing.DeviceToken)
	response, err := client.Do(request)
	if err != nil {
		return 0, err
	}
	defer response.Body.Close()
	return response.StatusCode, nil
}
