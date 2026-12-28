package fleetgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// These tests drive the dial loop of spec 62 ("传输协议发现与连接" and "Gateway
// revision reporting") against a real WebSocket Hub over httptest.Server, so
// discovery, Bearer auth, the frame envelope, the post-open revision event and
// the reconnect decision are exercised over the transport a device actually
// uses rather than through a hand-wired mock.

// testDeviceToken is the 43-character base64url credential shape the Hub
// issues; the gateway must present it as a Bearer credential on every
// device-surface request.
const testDeviceToken = "ABCDEFGHabcdefghij0123456789_-KLMNOPQRSTUvw"

// testRevision is a released layout digest (any 64-hex string).
const testRevision = "54bf2563697c76c45c5e3ec915313a4f2ac0cb8a19ca1c388a86bc98c0de567d"

// hubStage is what the test Hub does on one dial: how it answers discovery and
// the upgrade, and how it treats the accepted connection.
type hubStage struct {
	discovery    string        // transports body; "" publishes protocol_version 1 + websocket
	upgradeCode  int           // non-zero refuses the WebSocket upgrade with that status
	hangUpAfter  time.Duration // hang up on the connection after it opens (0: keep open)
	kickOut      bool          // close as 1008 Unauthorized once the pairing connects:
	                            // the Hub invalidated the credential on the live socket
	readThenIdle bool          // read a few frames, then stop reading: the peer falls behind
}

// fakeHub is a Hub device surface: the transports advertisement, the WebSocket
// upgrade, and Hub-originated requests whose responses it matches by id.
type fakeHub struct {
	t      *testing.T
	server *httptest.Server

	mu        sync.Mutex
	staged    []hubStage
	authority []string
	requests  int
	upgrades  int
	sockets   []*websocket.Conn
	waiters   map[string]chan map[string]any
}

func newFakeHub(t *testing.T) *fakeHub {
	t.Helper()
	hub := &fakeHub{t: t, waiters: map[string]chan map[string]any{}}
	hub.server = httptest.NewServer(http.HandlerFunc(hub.serve))
	t.Cleanup(hub.server.Close)
	return hub
}

func (h *fakeHub) origin() string { return h.server.URL }

// stage queues one dial's worth of Hub behaviour; dial attempts consume stages
// in order, which is how a test schedules "accept, then drop, then steady".
func (h *fakeHub) stage(stages ...hubStage) {
	h.mu.Lock()
	h.staged = append(h.staged, stages...)
	h.mu.Unlock()
}

// request sends one Hub-originated request frame over the live device
// connection and returns the gateway's response frame carrying that id.
func (h *fakeHub) request(op string, params map[string]any) map[string]any {
	h.t.Helper()
	if params == nil {
		params = map[string]any{}
	}
	h.mu.Lock()
	socket := h.currentSocket()
	h.requests++
	id := fmt.Sprintf("hub-%d", h.requests)
	if socket == nil {
		h.mu.Unlock()
		h.t.Fatal("the gateway never brought a device connection up")
	}
	waiter := make(chan map[string]any, 1)
	h.waiters[id] = waiter
	h.mu.Unlock()
	body, err := json.Marshal(map[string]any{
		"v": ProtocolVersion, "type": "request", "id": id, "op": op, "params": params,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := socket.Write(ctx, websocket.MessageText, body); err != nil {
		h.t.Fatalf("the Hub could not send over the device connection: %v", err)
	}
	select {
	case reply := <-waiter:
		return reply
	case <-ctx.Done():
		h.mu.Lock()
		delete(h.waiters, id)
		h.mu.Unlock()
		h.t.Fatalf("the gateway never answered Hub request %s (%s)", id, op)
	}
	return nil
}

func (h *fakeHub) currentSocket() *websocket.Conn {
	if len(h.sockets) == 0 {
		return nil
	}
	return h.sockets[len(h.sockets)-1]
}

func (h *fakeHub) serve(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/api/fleet/device/transports":
		h.mu.Lock()
		h.authority = append(h.authority, r.Header.Get("Authorization"))
		stage := hubStage{}
		if len(h.staged) > 0 {
			stage = h.staged[0]
		}
		h.mu.Unlock()
		body := `{"protocol_version":1,"transports":["websocket"]}`
		if stage.discovery != "" {
			body = stage.discovery
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	case "/api/fleet/device/connect":
		h.mu.Lock()
		h.authority = append(h.authority, r.Header.Get("Authorization"))
		h.upgrades++
		stage := hubStage{}
		if len(h.staged) > 0 {
			stage = h.staged[0]
			if len(h.staged) > 1 {
				h.staged = h.staged[1:]
			}
		}
		h.mu.Unlock()
		if stage.upgradeCode != 0 {
			http.Error(w, "try again", stage.upgradeCode)
			return
		}
		h.accept(r, w, stage)
	default:
		h.t.Errorf("the gateway requested the unexpected Hub path %q", r.URL.Path)
		http.NotFound(w, r)
	}
}

// accept completes one device upgrade and then owns every read on that socket:
// the first frame must be the gateway's `gateway.revision` event, responses are
// matched to waiting Hub requests by id, and Hub requests get an answer.
func (h *fakeHub) accept(r *http.Request, w http.ResponseWriter, stage hubStage) {
	socket, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	h.mu.Lock()
	h.sockets = append(h.sockets, socket)
	h.mu.Unlock()
	// The HTTP handler returns once the upgrade completes and the
	// request context dies with it; the socket lifetime is the test's.
	go h.serveSocket(context.WithoutCancel(r.Context()), socket, stage)
}

func (h *fakeHub) serveSocket(ctx context.Context, socket *websocket.Conn, stage hubStage) {
	defer socket.CloseNow()
	if !h.readRevision(socket) {
		return
	}
	if stage.kickOut {
		// The Hub removed the device (confirm-before-delete unenroll): the
		// live connection dies with the Hub's authoritative closure, and the
		// tailnet node may be gone before any later HTTP 401 could arrive.
		_ = socket.Close(websocket.StatusPolicyViolation, "Unauthorized")
		return
	}
	if stage.hangUpAfter > 0 {
		timer := time.AfterFunc(stage.hangUpAfter, func() {
			_ = socket.Close(websocket.StatusTryAgainLater, "hub rotating")
		})
		defer timer.Stop()
	}
	idle := time.AfterFunc(2*time.Minute, func() {
		_ = socket.Close(websocket.StatusTryAgainLater, "test socket idle")
	})
	defer idle.Stop()
	reads := 0
	for {
		if stage.readThenIdle && reads >= 2 {
			// The peer stops draining: the gateway must notice and redial.
			if _, err := waitClosed(ctx, 30*time.Second); err != nil {
				return
			}
			return
		}
		callCtx, cancel := context.WithTimeout(ctx, 60*time.Second)
		_, raw, err := socket.Read(callCtx)
		cancel()
		if err != nil {
			return
		}
		reads++
		var frame struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			OK   *bool  `json:"ok"`
		}
		if json.Unmarshal(raw, &frame) != nil {
			continue
		}
		switch frame.Type {
		case "request":
			reply, err := json.Marshal(ResponseFrame(frame.ID, map[string]any{"served": true}, nil))
			if err != nil {
				return
			}
			if err := socket.Write(ctx, websocket.MessageText, reply); err != nil {
				return
			}
		case "response":
			h.mu.Lock()
			waiter := h.waiters[frame.ID]
			delete(h.waiters, frame.ID)
			h.mu.Unlock()
			if waiter != nil {
				var decoded map[string]any
				if json.Unmarshal(raw, &decoded) == nil {
					waiter <- decoded
				}
			}
		}
	}
}

// waitClosed parks until ctx ends or the timeout passes.
func waitClosed(ctx context.Context, timeout time.Duration) (bool, error) {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false, ctx.Err()
	case <-timer.C:
		return true, nil
	}
}

func (h *fakeHub) readRevision(socket *websocket.Conn) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, raw, err := socket.Read(ctx)
	if err != nil {
		h.t.Errorf("no gateway.revision event reached the Hub: %v", err)
		return false
	}
	var event struct {
		V        int     `json:"v"`
		Type     string  `json:"type"`
		Op       string  `json:"op"`
		Revision *string `json:"revision"`
	}
	if json.Unmarshal(raw, &event) != nil || event.V != ProtocolVersion ||
		event.Type != "event" || event.Op != "gateway.revision" || event.Revision == nil {
		h.t.Errorf("the first frame was not a gateway.revision event: %s", raw)
		return false
	}
	if *event.Revision != testRevision {
		h.t.Errorf("gateway.revision carried %q, want the installed digest %q", *event.Revision, testRevision)
	}
	return true
}

func (h *fakeHub) authorizations() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string{}, h.authority...)
}

func (h *fakeHub) upgradeCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.upgrades
}

func (h *fakeHub) acceptedSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.sockets)
}

func waitFor(t *testing.T, timeout time.Duration, what string, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func serveInBackground(t *testing.T, connection *Connection, token string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- connection.Serve(ctx, token) }()
	t.Cleanup(func() {
		cancel()
		select {
		case err := <-done:
			if err != nil && !errors.Is(err, context.Canceled) {
				t.Errorf("Serve returned %v", err)
			}
		case <-time.After(20 * time.Second):
			t.Error("Serve did not return after its context ended")
		}
	})
}

// TestConnectionAuthenticatesAnswersByFrameIDAndPublishesItsRevision is the
// authenticated envelope round trip of spec 62 over one real device
// connection: discovery and the upgrade both carry the Bearer device token, the
// connection publishes `gateway.revision` the moment it opens, and every Hub
// request is answered with a response frame carrying that request's id.
func TestConnectionAuthenticatesAnswersByFrameIDAndPublishesItsRevision(t *testing.T) {
	hub := newFakeHub(t)
	hub.stage(hubStage{})
	catalog := newStaticCatalog(t, 1)
	ops := NewOps(OpsOptions{Catalog: catalog, NewWorker: failingWorkerFactory(t)})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	serveInBackground(t, connection, testDeviceToken)

	waitFor(t, 20*time.Second, "the Hub to see an authenticated device connection", func() bool {
		return hub.acceptedSockets() >= 1 && len(hub.authorizations()) >= 2
	})

	list := hub.request("sessions.list", nil)
	if list["ok"] != true {
		t.Fatalf("sessions.list over the device connection = %v", list)
	}
	result, _ := list["result"].(map[string]any)
	if result == nil {
		t.Fatalf("sessions.list result = %v", list["result"])
	}
	sessions, _ := result["sessions"].([]any)
	if len(sessions) != 1 || sessions[0].(map[string]any)["id"] != "session-00" {
		t.Fatalf("sessions = %v, want the catalog's one session", result["sessions"])
	}
	if list["v"] != float64(ProtocolVersion) {
		t.Fatalf("the response envelope dropped the protocol version: %v", list)
	}

	unsupported := hub.request("pi.nope", nil)
	if unsupported["ok"] != false {
		t.Fatalf("an unknown op was not refused: %v", unsupported)
	}
	failure, _ := unsupported["error"].(map[string]any)
	if failure["code"] != CodeUnsupported {
		t.Fatalf("an unknown op failed with %v, want %q", unsupported["error"], CodeUnsupported)
	}
	// Correlation is asserted by the Hub helper: an answer under the wrong id
	// fails the test where it arrives.

	for _, header := range hub.authorizations() {
		if header != "Bearer "+testDeviceToken {
			t.Fatalf("a device request carried %q, want the Bearer device token", header)
		}
	}
	if len(hub.authorizations()) < 2 {
		t.Fatalf("discovery and the upgrade must both present the credential, saw %d requests",
			len(hub.authorizations()))
	}
}

// TestConnectionReconnectsWhenTheHubDropsTheSocket proves the dial loop's
// reconnect decision: a Hub-side hang-up and a refused upgrade are transient,
// so the whole ceremony — discovery, Bearer auth, revision event — repeats, and
// Serve keeps dialing until ctx ends.
func TestConnectionReconnectsWhenTheHubDropsTheSocket(t *testing.T) {
	hub := newFakeHub(t)
	// A connection the Hub hangs up on, one refused upgrade, then steady.
	hub.stage(
		hubStage{hangUpAfter: 50 * time.Millisecond},
		hubStage{hangUpAfter: 50 * time.Millisecond},
		hubStage{upgradeCode: http.StatusTooManyRequests},
		hubStage{},
	)
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	serveInBackground(t, connection, testDeviceToken)

	// The schedule of spec 62 grows fast on purpose; the third redial waits on
	// the order of a minute. The stage list only has four entries, so reaching
	// the fourth dial proves the whole drop/refuse/reconnect ceremony repeated.
	waitFor(t, 3*time.Minute, "four Hub connection attempts (drop, drop, refusal, reconnect)", func() bool {
		return hub.upgradeCount() >= 4
	})
	if connection.Closed() {
		t.Fatal("a Hub-side socket drop must not retire the pairing")
	}
	waitFor(t, 20*time.Second, "every attempt to re-present the credential", func() bool {
		return len(hub.authorizations()) >= 6
	})
	for _, header := range hub.authorizations() {
		if header != "Bearer "+testDeviceToken {
			t.Fatalf("a reconnect carried %q, want the Bearer device token", header)
		}
	}
}

// TestConnectionStopsDialingWhenTheHubRetiresTheCredential pins the credential
// boundary of spec 62/63: an authoritative 401 ends the dial loop with
// ErrCredentialRetired after one attempt — no retry storm — where a transient
// failure keeps backing off.
func TestConnectionStopsDialingWhenTheHubRetiresTheCredential(t *testing.T) {
	hub := newFakeHub(t)
	hub.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hub.mu.Lock()
		hub.authority = append(hub.authority, r.Header.Get("Authorization"))
		hub.mu.Unlock()
		http.Error(w, "gone", http.StatusUnauthorized)
	})
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	err := connection.Serve(context.Background(), testDeviceToken)
	if !errors.Is(err, ErrCredentialRetired) {
		t.Fatalf("Serve = %v, want ErrCredentialRetired", err)
	}
	if got := len(hub.authorizations()); got != 1 {
		t.Fatalf("the retired pairing dialled %d times; a 401 must stop dialing", got)
	}
}

// TestConnectionTreatsAnUnauthorizedClosureAsRetirement covers the
// confirm-before-delete unenroll: once the Hub confirms node removal the
// pairing's route is gone, so the 1008 "Unauthorized" close on the live
// socket — not a future 401 — is what the device reliably observes. It must
// end the dial loop like an HTTP 401 does.
func TestConnectionTreatsAnUnauthorizedClosureAsRetirement(t *testing.T) {
	hub := newFakeHub(t)
	hub.stage(hubStage{kickOut: true})
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	err := connection.Serve(context.Background(), testDeviceToken)
	if !errors.Is(err, ErrCredentialRetired) {
		t.Fatalf("Serve = %v, want ErrCredentialRetired", err)
	}
	if got := hub.upgradeCount(); got != 1 {
		t.Fatalf("the retired pairing upgraded %d times; the authoritative close must stop dialing", got)
	}
}

// TestConnectionKeepsDialingOnOtherClosures keeps the close-code contract
// narrow: an ordinary Hub restart (TryAgainLater) is transient and must not
// clear the credential.
func TestConnectionKeepsDialingOnOtherClosures(t *testing.T) {
	hub := newFakeHub(t)
	hub.stage(hubStage{hangUpAfter: 10 * time.Millisecond}, hubStage{upgradeCode: http.StatusServiceUnavailable})
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	err := connection.Serve(ctx, testDeviceToken)
	if errors.Is(err, ErrCredentialRetired) {
		t.Fatalf("Serve = %v; a routine Hub hang-up must not retire the credential", err)
	}
	if !errors.Is(err, context.DeadlineExceeded) && !errors.Is(err, context.Canceled) {
		t.Fatalf("Serve = %v, want the test deadline", err)
	}
	if hub.upgradeCount() < 2 {
		t.Fatalf("only %d upgrades; the pairing must keep retrying a transient close", hub.upgradeCount())
	}
}

// TestConnectionRefusesToDialAnUnenrolledPairing pins the local credential
// gate: without a well-formed device token the gateway never touches the
// network and reports the re-enroll hint instead.
func TestConnectionRefusesToDialAnUnenrolledPairing(t *testing.T) {
	hub := newFakeHub(t)
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	err := connection.runOnce(context.Background(), "short-token")
	if err == nil || !strings.Contains(err.Error(), "enroll") {
		t.Fatalf("one dial = %v, want the re-enroll hint", err)
	}
	if got := len(hub.authorizations()); got != 0 {
		t.Fatalf("an unenrolled pairing sent %d Hub requests", got)
	}
}

// TestConnectionNeverFallsBackFromPinnedOrUnofferedTransports pins spec 62: a
// protocol-version mismatch, or a Hub that does not offer the transport the
// pairing explicitly selected, fails the attempt without reaching the upgrade,
// and stays a transient failure that keeps backing off.
func TestConnectionNeverFallsBackFromPinnedOrUnofferedTransports(t *testing.T) {
	for _, tc := range []struct {
		name      string
		discovery string
		pin       string
	}{
		{name: "protocol mismatch", discovery: `{"protocol_version":2,"transports":["websocket"]}`},
		{name: "no websocket offered", discovery: `{"protocol_version":1,"transports":[]}`},
		{name: "pinned transport retired", discovery: `{"protocol_version":1,"transports":["websocket"]}`, pin: "quic"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			hub := newFakeHub(t)
			hub.stage(hubStage{discovery: tc.discovery})
			ops := NewOps(OpsOptions{})
			connection := NewConnection(hub.origin(), tc.pin, nil, func() string { return testRevision }, ops)
			err := connection.runOnce(context.Background(), testDeviceToken)
			if err == nil {
				t.Fatal("one dial succeeded on an unusable transport advertisement")
			}
			if hub.upgradeCount() != 0 {
				t.Fatalf("the pairing reached the WebSocket upgrade %d times past discovery", hub.upgradeCount())
			}
			if len(hub.authorizations()) == 0 {
				t.Fatal("discovery never presented the credential")
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			if err := connection.Serve(ctx, testDeviceToken); !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("Serve = %v, want a transient failure that keeps backing off", err)
			}
		})
	}
}

// TestConnectionDropsOutputThatOutrunsThePeer pins the send budget: a Hub that
// stops draining must make the gateway drop and redial rather than let queued
// output grow past the transport's bound.
func TestConnectionDropsOutputThatOutrunsThePeer(t *testing.T) {
	hub := newFakeHub(t)
	hub.stage(hubStage{readThenIdle: true}, hubStage{readThenIdle: true})
	ops := NewOps(OpsOptions{})
	connection := NewConnection(hub.origin(), "", nil, func() string { return testRevision }, ops)
	serveInBackground(t, connection, testDeviceToken)

	waitFor(t, 20*time.Second, "the Hub to accept the device connection", func() bool {
		return hub.acceptedSockets() > 0
	})
	payload := strings.Repeat("x", 64*1024)
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		connection.Publish("sessions.changed", map[string]any{"pad": payload})
		if hub.upgradeCount() >= 2 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("output past the send budget never dropped the connection (upgrades: %d)", hub.upgradeCount())
}

// TestConnectionScopeMatchesTheOpsScopeSpelling keeps the connection's scope
// key and the ops handler's release path in lockstep: a drifted spelling would
// silently leak leases and subscriptions on disconnect.
func TestConnectionScopeMatchesTheOpsScopeSpelling(t *testing.T) {
	ops := NewOps(OpsOptions{})
	trailing := NewConnection("http://hub.example/", "", nil, nil, ops)
	plain := NewConnection("http://hub.example", "", nil, nil, ops)
	if trailing.Scope() != plain.Scope() {
		t.Fatalf("Scope() drifted with a trailing slash: %q vs %q", trailing.Scope(), plain.Scope())
	}
	if !strings.HasPrefix(trailing.Scope(), "hub:") {
		t.Fatalf("Scope() = %q, want the ops scope spelling", trailing.Scope())
	}
}

// TestBackoffSchedule stays bounded and jittered: Fibonacci growth, a 120 s
// ceiling, and 0.8x–1.2x jitter so a fleet of devices does not reconnect in
// lockstep.
func TestBackoffSchedule(t *testing.T) {
	schedule := newBackoff()
	if first := schedule.next(); first < 800*time.Millisecond || first > 1200*time.Millisecond {
		t.Fatalf("first delay = %v, want one second of jitter", first)
	}
	// Fibonacci growth stays inside the jitter band around the raw schedule
	// until it saturates, and every delay past saturation is capped at 120 s.
	var last time.Duration
	for i := 0; i < 40; i++ {
		delay := schedule.next()
		if delay > 120*time.Second {
			t.Fatalf("delay %d = %v exceeds the 120 s ceiling", i, delay)
		}
		if delay < 800*time.Millisecond {
			t.Fatalf("delay %d = %v fell below the jitter floor", i, delay)
		}
		last = delay
	}
	if last < 96*time.Second {
		t.Fatalf("the schedule never saturated at its ceiling: last delay %v", last)
	}

}

var deviceTokenShape = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func TestValidDeviceTokenShape(t *testing.T) {
	if !deviceTokenShape.MatchString(testDeviceToken) || !ValidDeviceToken(testDeviceToken) {
		t.Fatalf("the test credential is not the shape the Hub issues")
	}
	for _, token := range []string{"", "short", testDeviceToken + "=", strings.Repeat(" ", 43),
		testDeviceToken[:42] + "!", testDeviceToken[:42] + "."} {
		if ValidDeviceToken(token) {
			t.Errorf("%q must not validate as a device credential", token)
		}
	}
}
