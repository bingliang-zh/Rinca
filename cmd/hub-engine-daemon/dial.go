// The Hub-dialer: engine devices reach the Hub's monitor, control, and event
// surfaces over a device-initiated connection (spec 63). Request and response
// frames carry the existing hub.hardware proto messages as JSON bodies — the
// same bodies the Connect handlers serve on the local :8192 listener — so the
// Hub never opens an inbound port for these surfaces.

package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"time"

	"buf.build/go/protovalidate"
	"github.com/bingliang-zh/Rinca/internal/deviceheartbeat"
	controlpb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1"
	monitorpb "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1"
	"github.com/coder/websocket"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

const (
	dialMaxFrameBytes  = 1024 * 1024
	dialRequestTimeout = 5 * time.Second
)

// hardwareSurfaces are the local Connect handlers the dialer proxies into —
// the same handlers the :8192 listener serves, minus the bearer guard (the
// dialer authenticates with the device token at the Hub instead).
type engineAnnouncement struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type mediaAnnouncement struct {
	engineAnnouncement
	Kind string `json:"kind"`
	Ops  bool   `json:"ops"`
}

type hardwareSurfaces struct {
	media      []mediaAnnouncement
	deviceName string
	engines    []engineAnnouncement
	monitor    http.Handler // nil on a host whose collector is unavailable
	control    http.Handler // nil without the control role
	live       *serviceRuntime
}

func (s hardwareSurfaces) current() (hardwareSurfaces, <-chan struct{}) {
	if s.live == nil {
		return s, nil
	}
	live := s.live
	live.mu.RLock()
	defer live.mu.RUnlock()
	s.deviceName = live.deviceName
	if s.deviceName == "" {
		hostname, _ := os.Hostname()
		if enginePlatform() == "Linux" {
			hostname, _, _ = strings.Cut(hostname, ".")
		}
		s.deviceName = env("HUB_ENGINE_DEVICE_NAME", hostname)
	}
	s.engines = live.engines
	if live.manager != nil {
		s.media = live.manager.media
	}
	if s.engines == nil {
		// An explicit empty catalog distinguishes idle devices from legacy agents.
		s.engines = []engineAnnouncement{}
	}
	s.control = nil
	if live.control != nil {
		s.control = http.HandlerFunc(live.serveControl)
	}
	return s, live.changed
}

func (s hardwareSurfaces) announce(ctx context.Context, conn *websocket.Conn) (<-chan struct{}, error) {
	current, changed := s.current()
	return changed, sendFrame(ctx, conn, map[string]any{
		"v": 1, "type": "event", "op": "engine.capabilities", "deviceName": current.deviceName,
		"monitor": current.monitor != nil, "control": current.control != nil, "engines": current.engines, "media": current.media,
	})
}

// devicePlaneDial routes one TCP connection to the Hub device surface. On a
// managed pairing it is the pairing's own tailnet node: after redeem the
// device-plane address is the published dial address, and reaching it
// requires the node (spec 63). It is nil only on the plain auth-off flow,
// where the LAN carries the device plane directly.
type devicePlaneDial func(ctx context.Context, network, address string) (net.Conn, error)

func (d devicePlaneDial) transport() *http.Transport {
	if d == nil {
		return nil
	}
	return &http.Transport{DialContext: d}
}

// The desktop host observes only transport state. Pairing credentials and
// retirement remain owned by dialHub, including across manual reconnects.
type dialObserver interface {
	begin(string, string, context.CancelFunc)
	online(string, bool)
	remove(string)
}
type observerKey struct{}

// dialHub keeps one device-initiated connection to hubURL alive and answers
// Hub requests from surfaces. It returns only when ctx is cancelled or the
// Hub authoritatively retired the credential (spec 63).
func dialHub(ctx context.Context, hubURL, stateFile string, surfaces hardwareSurfaces, validator protovalidate.Validator, route devicePlaneDial) error {
	observer, _ := ctx.Value(observerKey{}).(dialObserver)
	if observer != nil {
		defer observer.remove(stateFile)
	}
	for attempt := 0; ; attempt++ {
		current, cancel := context.WithCancel(ctx)
		if observer != nil {
			observer.begin(stateFile, hubURL, cancel)
		}
		err := runDialSession(current, hubURL, stateFile, surfaces, validator, route)
		if ctx.Err() != nil {
			cancel()
			return ctx.Err()
		}
		if errors.Is(err, errCredentialRetired) {
			cancel()
			// Authoritative invalidation retires the stored device token locally
			// and the daemon stops dialing this Hub (spec 63). For a managed
			// pairing this clears only that pairing's enrollment.json; the
			// pairing retirement marker and other pairings stay untouched.
			_ = os.Remove(stateFile)
			log.Printf("hub %s: %v", hubURL, err)
			return err
		}
		if current.Err() == nil && attempt%3 == 0 {
			log.Printf("hub %s dial unavailable: %v (retry scheduled)", hubURL, err)
		}
		select {
		case <-current.Done():
			attempt = -1
		case <-time.After(time.Duration(1+attempt%30) * time.Second):
		}
		cancel()
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
}

var errCredentialRetired = errors.New("the Hub retired this device credential; enroll again from the Hub")

func runDialSession(ctx context.Context, hubURL, stateFile string, surfaces hardwareSurfaces, validator protovalidate.Validator, route devicePlaneDial) error {
	contents, err := os.ReadFile(stateFile)
	if err != nil {
		return fmt.Errorf("no enrollment state at %s: %w", stateFile, err)
	}
	var state enrollState
	if json.Unmarshal(contents, &state) != nil || !deviceTokenPattern.MatchString(state.DeviceToken) {
		return errors.New("enrollment state carries no device token")
	}
	// Every device-surface request goes to the persisted dial address on
	// auth-on Hubs; the bootstrap URL only serves auth-off and bootstrap
	// (spec 63 mode binding — a tailnet outage means backoff, never a
	// downgrade to the public URL).
	hubURL = state.effectiveHubURL(hubURL)
	client := &http.Client{Timeout: 15 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if transport := route.transport(); transport != nil {
		// A managed pairing reaches the dial address only through its own
		// node; the plain LAN flow keeps the default transport.
		client.Transport = transport
	}
	discovery, err := discoverTransports(ctx, client, hubURL, state.DeviceToken)
	if err != nil {
		return err
	}
	if discovery.ProtocolVersion != 1 {
		return fmt.Errorf("hub protocol version %d unsupported; upgrade the agent and re-enroll", discovery.ProtocolVersion)
	}
	websocketTransport := false
	for _, transport := range discovery.Transports {
		if transport == "websocket" {
			websocketTransport = true
		}
	}
	if !websocketTransport {
		return errors.New("hub advertises no WebSocket device transport")
	}
	wsURL, err := connectURL(hubURL)
	if err != nil {
		return err
	}
	options := &websocket.DialOptions{
		HTTPHeader:      http.Header{"Authorization": []string{"Bearer " + state.DeviceToken}},
		CompressionMode: websocket.CompressionDisabled,
		// The connect handshake reaches the dial address through the same
		// transport as discovery: the pairing node, when one exists.
		HTTPClient: client,
	}
	conn, response, err := websocket.Dial(ctx, wsURL, options)
	if response != nil && response.Body != nil {
		response.Body.Close()
	}
	if err != nil {
		if response != nil && response.StatusCode == http.StatusUnauthorized {
			return fmt.Errorf("%w: %s", errCredentialRetired, hubURL)
		}
		return fmt.Errorf("connect %s: %w", wsURL, err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "daemon shutting down")
	conn.SetReadLimit(dialMaxFrameBytes)
	sessionCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	changed, err := surfaces.announce(sessionCtx, conn)
	if err != nil {
		return err
	}
	if err := sendFrame(sessionCtx, conn, map[string]any{
		"v": 1, "type": "event", "op": "gateway.revision", "revision": fleetGatewayRevision(),
	}); err != nil {
		return err
	}
	if observer, _ := ctx.Value(observerKey{}).(dialObserver); observer != nil {
		observer.online(stateFile, true)
		defer observer.online(stateFile, false)
	}
	if changed != nil {
		go func(changed <-chan struct{}) {
			for {
				select {
				case <-sessionCtx.Done():
					return
				case <-changed:
					var err error
					changed, err = surfaces.announce(sessionCtx, conn)
					if err != nil {
						cancel() // Wake the reader so the normal retry can reconnect.
						return
					}
				}
			}
		}(changed)
	}
	go deviceheartbeat.Watch(sessionCtx, conn, func(msg string) { log.Printf("hub %s: %s", hubURL, msg) })
	// A single ordered worker preserves control command order while the reader
	// dispatches WebSocket control frames. Bound queued work by Hub MAX_PENDING.
	type request struct {
		V      int             `json:"v"`
		Type   string          `json:"type"`
		ID     string          `json:"id"`
		Op     string          `json:"op"`
		Params json.RawMessage `json:"params"`
	}
	requests := make(chan request, 32)
	go func() {
		for {
			select {
			case <-sessionCtx.Done():
				return
			case frame := <-requests:
				if sessionCtx.Err() != nil {
					return
				}
				answer := answerHardwareRequest(sessionCtx, surfaces, validator, frame.ID, frame.Op, frame.Params)
				if err := sendFrame(sessionCtx, conn, answer); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	for {
		_, raw, err := conn.Read(sessionCtx)
		if err != nil {
			return fmt.Errorf("read from %s: %w", hubURL, err)
		}
		var frame request
		if json.Unmarshal(raw, &frame) != nil || frame.V != 1 || frame.Type != "request" {
			continue // Push and unknown frames need no answer from the daemon.
		}
		select {
		case requests <- frame:
		default:
			return errors.New("engine request queue full; reconnecting")
		}
	}
}

func sendFrame(ctx context.Context, conn *websocket.Conn, frame any) error {
	body, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	call, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	return conn.Write(call, websocket.MessageText, body)
}

// answerHardwareRequest proxies one Hub frame into the local Connect handler.
// The frame body is the Connect unary JSON body, forwarded byte-for-byte; the
// reply is validated against the shared contract before it is relayed.
func answerHardwareRequest(ctx context.Context, surfaces hardwareSurfaces, validator protovalidate.Validator,
	id, op string, params json.RawMessage) map[string]any {
	surfaces, _ = surfaces.current()
	// A frame error carries the Connect code plus, when the device answered
	// with a safe business message (operation_pending), that detail: the Hub
	// restores HTTP semantics from the pair, because every control refusal
	// shares the generic "aborted" Connect code.
	fail := func(code, detail string) map[string]any {
		problem := map[string]any{"code": code}
		if detail != "" {
			problem["message"] = detail
		}
		return map[string]any{"v": 1, "type": "response", "id": id, "ok": false, "error": problem}
	}
	var handler http.Handler
	var response proto.Message
	var procedure string
	switch op {
	case "hardware.get_snapshot":
		handler, response, procedure = surfaces.monitor, &monitorpb.GetSnapshotResponse{},
			"/hub.hardware.monitor.v1.HardwareMonitorService/GetSnapshot"
	case "hardware.get_status":
		handler, response, procedure = surfaces.control, &controlpb.GetStatusResponse{},
			"/hub.hardware.control.v1.HardwareControlService/GetStatus"
	case "hardware.set_service":
		handler, response, procedure = surfaces.control, &controlpb.SetModeResponse{},
			"/hub.hardware.control.v1.HardwareControlService/SetMode"
	default:
		return fail("unsupported_op", "")
	}
	if handler == nil {
		return fail("surface_unavailable", "")
	}
	if len(params) == 0 || json.Unmarshal(params, new(any)) != nil {
		params = []byte("{}")
	}
	callCtx, cancel := context.WithTimeout(ctx, dialRequestTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodPost, "http://device.local"+procedure, strings.NewReader(string(params)))
	if err != nil {
		return fail("proxy_error", "")
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Connect-Protocol-Version", "1")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	body := recorder.Body.Bytes()
	if recorder.Code != http.StatusOK {
		code := "device_error"
		var connectError struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		// The Connect code alone is not enough for the Hub to restore the HTTP
		// semantics (every control refusal arrives as an "aborted" Connect
		// error); the safe business message rides as the detail.
		detail := ""
		if json.Unmarshal(body, &connectError) == nil && safeFrameCode(connectError.Code) {
			code = connectError.Code
			if safeFrameCode(connectError.Message) {
				detail = connectError.Message
			}
		}
		log.Printf("engine frame %s answered %d (%s): %s", op, recorder.Code,
			strings.Join([]string{code, detail}, "/"), strings.TrimSpace(string(body)))
		return fail(code, detail)
	}
	if protojson.Unmarshal(body, response) != nil {
		log.Printf("engine frame %s produced unparseable body: %.200s", op, string(body))
		return fail("contract_violation", "")
	}
	if err := validator.Validate(response); err != nil {
		log.Printf("engine frame %s failed contract validation: %v", op, err)
		return fail("contract_violation", "")
	}
	var payload any
	if json.Unmarshal(body, &payload) != nil {
		return fail("proxy_error", "")
	}
	return map[string]any{"v": 1, "type": "response", "id": id, "ok": true, "result": payload}
}

func safeFrameCode(code string) bool {
	if code == "" || len(code) > 64 {
		return false
	}
	for _, r := range code {
		if !(r == '_' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9') {
			return false
		}
	}
	return true
}

type transportDiscovery struct {
	ProtocolVersion int      `json:"protocol_version"`
	Transports      []string `json:"transports"`
}

func discoverTransports(ctx context.Context, client *http.Client, hubURL, deviceToken string) (transportDiscovery, error) {
	callCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(callCtx, http.MethodGet, hubURL+"/api/fleet/device/transports", nil)
	if err != nil {
		return transportDiscovery{}, err
	}
	request.Header.Set("Authorization", "Bearer "+deviceToken)
	response, err := client.Do(request)
	if err != nil {
		return transportDiscovery{}, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized {
		return transportDiscovery{}, fmt.Errorf("%w: %s", errCredentialRetired, hubURL)
	}
	if response.StatusCode != http.StatusOK {
		return transportDiscovery{}, fmt.Errorf("transport discovery returned %d", response.StatusCode)
	}
	var discovery transportDiscovery
	if json.NewDecoder(io.LimitReader(response.Body, 8192)).Decode(&discovery) != nil {
		return transportDiscovery{}, errors.New("invalid transport discovery")
	}
	return discovery, nil
}

func connectURL(hubURL string) (string, error) {
	switch {
	case strings.HasPrefix(hubURL, "https://"):
		return "wss://" + strings.TrimPrefix(hubURL, "https://") + "/api/fleet/device/connect", nil
	case strings.HasPrefix(hubURL, "http://"):
		return "ws://" + strings.TrimPrefix(hubURL, "http://") + "/api/fleet/device/connect", nil
	default:
		return "", fmt.Errorf("unsupported Hub URL %q", hubURL)
	}
}

// fleetGatewayRevision publishes a stable device revision on the shared event
// plane, derived from immutable local identity, never from per-session data.
func fleetGatewayRevision() string {
	seed := "engine-services-v1\x00" + os.Getenv("HUB_ENGINE_PAIRINGS_DIR")
	digest := sha256.Sum256([]byte(seed))
	return fmt.Sprintf("%x", digest)
}
