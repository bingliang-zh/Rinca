package fleetgateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// blockingWorker blocks State() until release is closed, simulating a hung or
// slow Pi sidecar RPC.
type blockingWorker struct {
	*fakeWorker
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (w *blockingWorker) State() (*WorkerState, error) {
	w.once.Do(func() { close(w.entered) })
	<-w.release
	return w.fakeWorker.State()
}

func TestConnectionAnswersPingAndFastOpsWhileSlowOpBlocks(t *testing.T) {
	catalog := &fakeCatalog{
		sessions: []SessionInfo{
			{ID: "sess-slow", Path: "/tmp/slow.jsonl", Cwd: "/tmp", Created: time.Now(), Modified: time.Now(), MessageCount: 1},
		},
	}
	worker := &blockingWorker{
		fakeWorker: newFakeWorker("sess-slow", "/tmp/slow.jsonl"),
		entered:    make(chan struct{}),
		release:    make(chan struct{}),
	}
	ops := NewOps(OpsOptions{
		WorkingDirectory: func() string { return "/tmp" },
		Catalog:          catalog,
		NewWorker: func(cwd, sessionFile string) (PiWorker, error) {
			return worker, nil
		},
	})
	defer ops.Stop()

	hub := newFakeHub(t)
	conn := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	conn.Log = func(string) {}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = conn.Serve(ctx, testDeviceToken) }()

	waitFor(t, 5*time.Second, "gateway connects", func() bool { return hub.acceptedSockets() > 0 })

	// Launch a slow session.snapshot in the background; it will block in worker.State().
	slowDone := make(chan map[string]any, 1)
	go func() {
		slowDone <- hub.request("session.snapshot", map[string]any{"session": "sess-slow"})
	}()

	select {
	case <-worker.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("slow worker.State() was never reached")
	}

	// 1. Hub WebSocket Ping MUST succeed promptly while the slow op is blocked
	//    (otherwise Hub heartbeat terminates the device connection).
	pingCtx, cancelPing := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancelPing()
	hub.mu.Lock()
	sock := hub.currentSocket()
	hub.mu.Unlock()
	if err := sock.Ping(pingCtx); err != nil {
		close(worker.release)
		t.Fatalf("Hub Ping starved while slow op was blocked: %v", err)
	}

	// 2. A fast sessions.list MUST NOT be head-of-line blocked by the slow op.
	fastDone := make(chan map[string]any, 1)
	go func() {
		fastDone <- hub.request("sessions.list", map[string]any{"limit": 10})
	}()
	select {
	case reply := <-fastDone:
		if reply["ok"] != true {
			close(worker.release)
			t.Fatalf("fast sessions.list failed: %v", reply)
		}
	case <-time.After(500 * time.Millisecond):
		close(worker.release)
		t.Fatal("fast sessions.list was head-of-line blocked by slow session.snapshot")
	}

	// 3. Unblock the slow worker and confirm its reply still arrives.
	close(worker.release)
	select {
	case reply := <-slowDone:
		if reply["ok"] != true {
			t.Fatalf("slow session.snapshot failed after unblock: %v", reply)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("slow session.snapshot never replied after worker unblocked")
	}
}

func TestConnectionResetsBackoffAfterStableSession(t *testing.T) {
	// Drive 4 consecutive "connect -> stay open -> Hub drops" cycles.
	// Without resetting backoff after a connected session, Fibonacci climbs
	// 1s -> 1s -> 2s -> 3s (with 0.8x..1.2x jitter), so the 4th reconnect delay
	// exceeds 2.2s. With reset, every reconnect delay stays at the 1s base (<= 1.6s).
	var mu sync.Mutex
	var closedAt []time.Time
	var acceptedAt []time.Time
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/fleet/device/transports":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"protocol_version":1,"transports":["websocket"]}`))
		case "/api/fleet/device/connect":
			socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
			if err != nil {
				return
			}
			// Read the initial gateway.revision frame so the connection is fully up.
			readCtx, cancelRead := context.WithTimeout(r.Context(), 3*time.Second)
			_, _, err = socket.Read(readCtx)
			cancelRead()
			if err != nil {
				_ = socket.CloseNow()
				return
			}
			mu.Lock()
			acceptedAt = append(acceptedAt, time.Now())
			attempt := len(acceptedAt)
			mu.Unlock()
			if attempt <= 4 {
				time.Sleep(150 * time.Millisecond)
				mu.Lock()
				closedAt = append(closedAt, time.Now())
				mu.Unlock()
				_ = socket.Close(websocket.StatusGoingAway, "simulated transient drop")
				return
			}
			// Keep the 5th connection open until the test cancels.
			<-r.Context().Done()
			_ = socket.CloseNow()
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	ops := NewOps(OpsOptions{WorkingDirectory: func() string { return "/tmp" }})
	defer ops.Stop()
	conn := NewConnection(server.URL, "", nil, func() string { return testRevision }, ops)
	conn.StableAfter = 100 * time.Millisecond
	conn.Log = func(string) {}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = conn.Serve(ctx, testDeviceToken) }()

	waitFor(t, 15*time.Second, "five connections", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(acceptedAt) >= 5
	})

	mu.Lock()
	defer mu.Unlock()
	for i := 0; i < 4; i++ {
		gap := acceptedAt[i+1].Sub(closedAt[i])
		if gap > 1600*time.Millisecond {
			t.Fatalf("reconnect #%d waited %v (> 1.6s), proving backoff was not reset after a live connection", i+1, gap)
		}
	}
}
