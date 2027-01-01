package deviceheartbeat

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestHeartbeatReleasesReadOnSilentPeer(t *testing.T) {
	done := make(chan struct{})
	defer close(done)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		socket, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer socket.CloseNow()
		<-done // no reads, so no pong and no close frame
	}))
	defer hub.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, hub.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	go watchHeartbeat(ctx, conn, 10*time.Millisecond, 100*time.Millisecond, func(string) {})
	if _, _, err := conn.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("stalled read was not released by the gateway: %v", err)
	}
}
