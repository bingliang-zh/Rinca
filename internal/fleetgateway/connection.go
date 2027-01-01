// The Hub device connection: transport discovery, the authenticated WebSocket
// device plane, the reconnect loop, and the gateway-level events every Hub
// connection expects (spec 62 "传输协议发现与连接" and "Gateway revision
// reporting").
//
// Rules this file owns: discovery runs before every dial and pins the protocol
// version; an auth-on pairing reaches its Hub only through its own embedded
// tailnet node (spec 63 mode binding — a tailnet outage means backoff, never a
// public-network fallback); reconnect uses jittered Fibonacci backoff; and
// output past the send budget drops the connection instead of growing without
// bound, because a Hub that cannot keep up must resynchronize rather than
// receive stale replay.

package fleetgateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/bingliang-zh/Rinca/internal/deviceheartbeat"
	"github.com/coder/websocket"
)

const (
	// maxSendQueuedBytes is the send budget of one device connection; the
	// retired Node gateway terminated its socket past 4 MiB buffered output.
	maxSendQueuedBytes = 4 * 1024 * 1024
	// dialTimeout bounds discovery and the WebSocket handshake.
	dialTimeout = 10 * time.Second
	// writeTimeout bounds one frame's flush to the socket.
	writeTimeout = 10 * time.Second
	// maxDiscoveryBytes bounds the discovery reply body.
	maxDiscoveryBytes = 8 * 1024
	// defaultStableAfter is how long a live Hub connection must stay up before
	// a subsequent disconnect resets the Fibonacci reconnect schedule back to 1s.
	defaultStableAfter = 30 * time.Second
	// maxConcurrentOps bounds simultaneous in-flight Hub requests per connection
	// (aligned with the Hub RPC limit) so conn.Read never blocks on slow ops.
	maxConcurrentOps = 32
)

// DeviceTokenPattern is the credential shape the Hub issues for both a device
// token and a one-time enrollment token: 32 random bytes, base64url, no
// padding.
var DeviceTokenPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

// ValidDeviceToken is the one spelling of that check for callers outside this
// package.
func ValidDeviceToken(token string) bool { return DeviceTokenPattern.MatchString(token) }

var revisionPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// ErrCredentialRetired marks an authoritative 401: the Hub retired this device
// credential, so the pairing's local token is cleared and dialing stops
// (spec 63). Transient failures never produce it.
var ErrCredentialRetired = errors.New("the Hub retired this device credential")

// errCredentialRetired is the internal spelling of the same sentinel.
var errCredentialRetired = ErrCredentialRetired

// errProtocolMismatch marks a Hub that speaks a different device protocol.
var errProtocolMismatch = errors.New("hub protocol version unsupported")

// TransportDiscovery is the `GET /api/fleet/device/transports` reply.
type TransportDiscovery struct {
	ProtocolVersion int      `json:"protocol_version"`
	Transports      []string `json:"transports"`
	Endpoints       *struct {
		// Unknown transport endpoints are ignored: the device surface has
		// exactly one transport.
		Unknown json.RawMessage `json:"-"`
	} `json:"endpoints"`
}

// TailnetDial routes one TCP connection through this pairing's embedded tailnet
// node. It is nil for a plain (auth-off) pairing that reaches the Hub directly.
type TailnetDial func(ctx context.Context, network, address string) (net.Conn, error)

func (d TailnetDial) transport() *http.Transport {
	if d == nil {
		return nil
	}
	return &http.Transport{DialContext: d}
}

// Connection is one Hub pairing's device connection. It is also the ops scope:
// everything the Hub subscribed to or leased dies with the connection.
type Connection struct {
	// HubURL is the address this pairing dials: the persisted dial address on
	// an auth-on Hub, the configured URL otherwise.
	HubURL   string
	Protocol string // optional explicit websocket pin; any other value fails
	Dial     TailnetDial
	// Revision reports this gateway's release digest ("" publishes null).
	Revision func() string
	// Log records connection state, never credentials or session content.
	Log func(string)
	// OnConnect observes an accepted device connection after revision publication.
	OnConnect func()
	// StableAfter overrides defaultStableAfter for focused tests.
	StableAfter time.Duration

	ops       *Ops
	closeOnce sync.Once
	closed    chan struct{}
	mu        sync.Mutex
	socket    *websocket.Conn
	retry     context.CancelFunc
	online    bool
	queued    int
}

// NewConnection binds one pairing to the device ops handler.
func NewConnection(hubURL, protocol string, dial TailnetDial, revision func() string, ops *Ops) *Connection {
	return &Connection{
		HubURL: hubURL, Protocol: protocol, Dial: dial, Revision: revision,
		ops: ops, closed: make(chan struct{}),
	}
}

// Scope identifies this connection in the ops handler.
func (c *Connection) Scope() string { return "hub:" + strings.TrimRight(c.HubURL, "/") }

// Closed reports whether the connection was closed for good.
func (c *Connection) Closed() bool {
	select {
	case <-c.closed:
		return true
	default:
		return false
	}
}

// Close ends the connection and releases everything the Hub held on it.
func (c *Connection) Close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.ops.ReleaseScope(c.Scope())
		c.mu.Lock()
		socket := c.socket
		c.mu.Unlock()
		if socket != nil {
			_ = socket.Close(websocket.StatusNormalClosure, "gateway shutting down")
		}
	})
}

func (c *Connection) stableAfter() time.Duration {
	if c.StableAfter > 0 {
		return c.StableAfter
	}
	return defaultStableAfter
}

// Online reports an accepted socket, not just a running dial loop.
func (c *Connection) Online() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.online
}

// Reconnect interrupts the current dial, session or backoff, never the pairing.
func (c *Connection) Reconnect() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.retry != nil {
		c.retry()
	}
}

// Serve keeps this pairing's device connection alive until ctx ends or the Hub
// authoritatively retires the credential.
func (c *Connection) Serve(ctx context.Context, deviceToken string) error {
	schedule := newBackoff()
	for {
		attempt, cancel := context.WithCancel(ctx)
		c.mu.Lock()
		c.retry = cancel
		c.mu.Unlock()
		connectedAt, err := c.runOnceTimed(attempt, deviceToken)
		if ctx.Err() != nil || (attempt.Err() == nil && errors.Is(err, context.Canceled)) {
			cancel()
			return contextOr(ctx, err)
		}
		if errors.Is(err, errCredentialRetired) {
			cancel()
			return err
		}
		if attempt.Err() != nil {
			cancel()
			schedule = newBackoff()
			continue
		}
		if !connectedAt.IsZero() && time.Since(connectedAt) >= c.stableAfter() {
			schedule = newBackoff()
		}
		delay := schedule.next()
		if err != nil {
			if !connectedAt.IsZero() {
				c.log(fmt.Sprintf("hub connection failed after %s (reconnecting in %s): %v",
					time.Since(connectedAt).Round(time.Millisecond), delay.Round(time.Millisecond), err))
			} else {
				c.log(fmt.Sprintf("hub connection failed (reconnecting in %s): %v",
					delay.Round(time.Millisecond), err))
			}
		}
		select {
		case <-attempt.Done():
			schedule = newBackoff()
		case <-time.After(delay):
		}
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
}

func contextOr(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func (c *Connection) log(message string) {
	logf := c.Log
	if logf == nil {
		logf = func(text string) { log.Print(text) }
	}
	logf(message)
}

// Publish delivers one gateway-level event to this connection (`sessions.changed`,
// `reply.completed`). A connection that cannot take it is dropped, not queued.
func (c *Connection) Publish(op string, fields map[string]any) {
	payload, err := json.Marshal(EventFrame(op, fields))
	if err != nil {
		return
	}
	c.send(payload)
}

// send writes one frame on the currently active connection under its send budget.
func (c *Connection) send(payload []byte) bool {
	return c.sendOn(nil, payload)
}

// sendOn writes one frame under the connection's send budget. When target is
// non-nil, the write only proceeds if target is still the active socket so a
// slow op from a previous connection never writes onto a replacement socket.
func (c *Connection) sendOn(target *websocket.Conn, payload []byte) bool {
	if len(payload) == 0 {
		return false
	}
	c.mu.Lock()
	socket := c.socket
	if socket == nil || (target != nil && socket != target) {
		c.mu.Unlock()
		return false
	}
	if c.queued+len(payload) > maxSendQueuedBytes {
		queued := c.queued
		c.mu.Unlock()
		c.log(fmt.Sprintf("hub %s send queue overflow (%d + %d bytes > %d); dropping socket",
			strings.TrimRight(c.HubURL, "/"), queued, len(payload), maxSendQueuedBytes))
		c.dropSocket(socket, "send queue overflow")
		return false
	}
	c.queued += len(payload)
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.queued -= len(payload)
		c.mu.Unlock()
	}()
	call, cancel := context.WithTimeout(context.Background(), writeTimeout)
	defer cancel()
	if err := socket.Write(call, websocket.MessageText, payload); err != nil {
		c.log(fmt.Sprintf("hub %s write failed (%d bytes): %v; dropping socket",
			strings.TrimRight(c.HubURL, "/"), len(payload), err))
		c.dropSocket(socket, "write failed")
		return false
	}
	return true
}

// dropSocket forces a reconnect when output outruns the peer or a write fails,
// closing only the specific socket that failed.
func (c *Connection) dropSocket(target *websocket.Conn, reason string) {
	if target == nil {
		return
	}
	_ = target.Close(websocket.StatusTryAgainLater, reason)
}

// runOnce performs one discovery + connect + serve cycle. It returns the time
// the connection became live (zero if it never completed handshake/revision)
// alongside the terminal error.
func (c *Connection) runOnce(ctx context.Context, deviceToken string) error {
	_, err := c.runOnceTimed(ctx, deviceToken)
	return err
}

func (c *Connection) runOnceTimed(ctx context.Context, deviceToken string) (connectedAt time.Time, err error) {
	if err := ctx.Err(); err != nil {
		return time.Time{}, err
	}
	if !ValidDeviceToken(deviceToken) {
		return time.Time{}, errors.New("no device credential for this Hub; run hub-fleet-gateway enroll first")
	}
	hubURL := strings.TrimRight(c.HubURL, "/")
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if transport := c.Dial.transport(); transport != nil {
		// A managed pairing reaches its dial address only through its own node;
		// the plain pairing keeps the default transport.
		client.Transport = transport
	}
	discovery, err := DiscoverTransports(ctx, client, hubURL, deviceToken)
	if err != nil {
		return time.Time{}, err
	}
	if discovery.ProtocolVersion != ProtocolVersion {
		return time.Time{}, fmt.Errorf("%w: hub reports %d; upgrade the agent and re-enroll", errProtocolMismatch, discovery.ProtocolVersion)
	}
	if !containsString(discovery.Transports, "websocket") {
		return time.Time{}, errors.New("hub advertises no WebSocket device transport")
	}
	if c.Protocol != "" && c.Protocol != "websocket" {
		// A stale config from a retired transport fails honestly instead of
		// pretending to speak it.
		return time.Time{}, fmt.Errorf("selected %s transport unavailable", strings.ToUpper(c.Protocol))
	}
	websocketURL, err := ConnectURL(hubURL)
	if err != nil {
		return time.Time{}, err
	}
	dialCtx, cancelDial := context.WithTimeout(ctx, dialTimeout)
	conn, response, err := websocket.Dial(dialCtx, websocketURL, &websocket.DialOptions{
		HTTPHeader:      http.Header{"Authorization": []string{"Bearer " + deviceToken}},
		CompressionMode: websocket.CompressionDisabled,
		HTTPClient:      client,
	})
	cancelDial()
	if response != nil && response.Body != nil {
		response.Body.Close()
	}
	if err != nil {
		if response != nil && response.StatusCode == http.StatusUnauthorized {
			return time.Time{}, fmt.Errorf("%w: %s", errCredentialRetired, hubURL)
		}
		return time.Time{}, fmt.Errorf("connect %s: %w", websocketURL, err)
	}
	sessionCtx, cancelSession := context.WithCancel(ctx)
	defer cancelSession()
	conn.SetReadLimit(MaxFrameBytes)
	scope := c.Scope()
	c.mu.Lock()
	c.socket = conn
	c.queued = 0
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		if c.socket == conn {
			c.socket = nil
			c.online = false
		}
		c.mu.Unlock()
		c.ops.ReleaseScope(scope)
		_ = conn.Close(websocket.StatusNormalClosure, "gateway reconnecting")
	}()
	if !c.sendOn(conn, mustMarshal(EventFrame("gateway.revision", map[string]any{"revision": c.reportedRevision()}))) {
		return time.Time{}, errors.New("hub rejected the revision event")
	}
	connectedAt = time.Now()
	c.mu.Lock()
	c.online = true
	c.mu.Unlock()
	c.log("hub connected")
	go deviceheartbeat.Watch(sessionCtx, conn, func(msg string) { c.log(c.HubURL + ": " + msg) })
	if c.OnConnect != nil {
		c.OnConnect()
	}
	// Dispatch each request off the read loop with a bounded concurrency cap so
	// slow disk/worker operations can never starve WebSocket Ping/Pong control
	// frames or head-of-line block unrelated sessions.
	sem := make(chan struct{}, maxConcurrentOps)
	sendReply := func(frame map[string]any) bool {
		return c.sendOn(conn, mustMarshal(frame))
	}
	for {
		_, raw, err := conn.Read(sessionCtx)
		if err != nil {
			if sessionCtx.Err() != nil {
				return connectedAt, sessionCtx.Err()
			}
			if isHubUnauthorizedClosure(err) {
				// The Hub confirmed the credential is gone by closing the live
				// connection; the node may already be off the tailnet, so a
				// later 401 is not guaranteed to arrive.
				return connectedAt, fmt.Errorf("%w: the Hub closed this device connection as unauthorized", errCredentialRetired)
			}
			return connectedAt, fmt.Errorf("read from %s: %w", hubURL, err)
		}
		if len(raw) > MaxFrameBytes {
			return connectedAt, errors.New("hub frame exceeded the transport limit")
		}
		frame := append([]byte(nil), raw...)
		select {
		case sem <- struct{}{}:
			go func() {
				defer func() { <-sem }()
				c.ops.Handle(frame, scope, sendReply)
			}()
		default:
			if req, decErr := DecodeRequest(frame); decErr == nil {
				go sendReply(FailureFrame(req.ID, CodeUnavailable, "Device busy"))
			}
		}
	}
}

// isHubUnauthorizedClosure recognises the Hub's authoritative invalidation
// over the live socket: close code 1008 with the reason the Hub uses after
// the device token was revoked or the device was removed (confirm-before-
// delete unenroll). The pairing's tailnet node can be gone the instant the
// Hub confirms removal, so this closure — not a later HTTP 401 — is what a
// removed device reliably observes.
func isHubUnauthorizedClosure(err error) bool {
	var closeErr websocket.CloseError
	return errors.As(err, &closeErr) && closeErr.Code == websocket.StatusPolicyViolation && closeErr.Reason == "Unauthorized"
}

// reportedRevision publishes the release digest; an unavailable digest goes out
// as the explicit null the Hub understands.
func (c *Connection) reportedRevision() any {
	if c.Revision == nil {
		return nil
	}
	revision := c.Revision()
	if !revisionPattern.MatchString(revision) {
		return nil
	}
	return revision
}

func mustMarshal(value any) []byte {
	payload, err := json.Marshal(value)
	if err != nil {
		return nil
	}
	return payload
}

// DiscoverTransports reads the Hub's device transport advertisement.
func DiscoverTransports(ctx context.Context, client *http.Client, hubURL, deviceToken string) (TransportDiscovery, error) {
	callCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodGet, hubURL+"/api/fleet/device/transports", nil)
	if err != nil {
		return TransportDiscovery{}, err
	}
	request.Header.Set("Authorization", "Bearer "+deviceToken)
	response, err := client.Do(request)
	if err != nil {
		return TransportDiscovery{}, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized {
		return TransportDiscovery{}, fmt.Errorf("%w: %s", errCredentialRetired, hubURL)
	}
	if response.StatusCode != http.StatusOK {
		return TransportDiscovery{}, fmt.Errorf("transport discovery returned %d", response.StatusCode)
	}
	var discovery TransportDiscovery
	if json.NewDecoder(io.LimitReader(response.Body, maxDiscoveryBytes)).Decode(&discovery) != nil {
		return TransportDiscovery{}, errors.New("invalid transport discovery")
	}
	return discovery, nil
}

// ConnectURL maps a Hub origin to the device WebSocket endpoint.
func ConnectURL(hubURL string) (string, error) {
	switch {
	case strings.HasPrefix(hubURL, "https://"):
		return "wss://" + strings.TrimPrefix(hubURL, "https://") + "/api/fleet/device/connect", nil
	case strings.HasPrefix(hubURL, "http://"):
		return "ws://" + strings.TrimPrefix(hubURL, "http://") + "/api/fleet/device/connect", nil
	default:
		return "", fmt.Errorf("unsupported Hub URL %q", hubURL)
	}
}

func containsString(values []string, wanted string) bool {
	for _, value := range values {
		if value == wanted {
			return true
		}
	}
	return false
}

// backoff is the jittered Fibonacci schedule the retired gateway used: bounded
// growth, 0.8x–1.2x jitter, and a reset on every fresh connection attempt.
type backoff struct {
	a, b int
}

func newBackoff() *backoff { return &backoff{a: 1, b: 1} }

func (b *backoff) next() time.Duration {
	seconds := b.a
	b.a, b.b = b.b, minInt(b.a+b.b, 120)
	jitter := 0.8 + rand.Float64()*0.4
	// Jitter first, ceiling second — the retired gateway's exact shape: the
	// bound is a hard 120 s, not 120 s plus jitter.
	return time.Duration(math.Min(float64(seconds*1000)*jitter, 120000) * float64(time.Millisecond))
}

func minInt(left, right int) int {
	if left < right {
		return left
	}
	return right
}

var _ = url.Parse
