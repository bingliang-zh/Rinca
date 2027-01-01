package fleetgateway

import (
	"context"
	"fmt"
	"time"

	"github.com/coder/websocket"
)

// A tailnet path can stop delivering both data and the Hub's eventual close
// frame. Probe from this end too. Ping needs the existing concurrent Read loop
// to dispatch its matching pong; never start a second reader here.
func watchHeartbeat(ctx context.Context, conn *websocket.Conn, interval, timeout time.Duration, log func(string)) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		probe, cancel := context.WithTimeout(ctx, timeout)
		err := conn.Ping(probe)
		expired := probe.Err() == context.DeadlineExceeded
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err == nil {
			continue
		}
		// Preserve the reader's close reason (including revoked credentials)
		// when the peer has already closed. Only force a local timeout.
		if expired {
			log(fmt.Sprintf("hub heartbeat timed out after %s; reconnecting", timeout))
			_ = conn.CloseNow()
		}
		return
	}
}
