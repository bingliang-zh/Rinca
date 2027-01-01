// Package deviceheartbeat detects silent transport failures on paired device sockets.
package deviceheartbeat

import (
	"context"
	"fmt"
	"time"

	"github.com/coder/websocket"
)

// Watch runs alongside the sole WebSocket reader until its session ends.
func Watch(ctx context.Context, conn *websocket.Conn, log func(string)) {
	watchHeartbeat(ctx, conn, 10*time.Second, 15*time.Second, log)
}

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
			_ = conn.CloseNow()
			log(fmt.Sprintf("hub heartbeat timed out after %s; reconnecting", timeout))
		}
		return
	}
}
