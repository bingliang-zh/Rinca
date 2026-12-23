// The Hub–Gateway device frame protocol (spec 62), shared by the gateway
// connection and its operations handler so tests can drive the handler over a
// fake transport.
//
// Frames are JSON objects: `{"v":1,"type":"request"|"response"|"event", ...}`.
// Responses answer by `id`; events carry either an `op` (connection-level
// events such as `gateway.revision`, `sessions.changed`, `reply.completed`) or
// a `subscription` plus the Pi `event` payload.

package fleetgateway

import (
	"encoding/json"
	"fmt"
)

// ProtocolVersion is the only frame envelope version this gateway speaks; a
// Hub advertising anything else means "upgrade the agent and re-enroll".
const ProtocolVersion = 1

// Maximum inbound frame size, matching the Hub's transport limit.
const MaxFrameBytes = 1024 * 1024

// Error codes of spec 62. Error messages never carry tokens or paths.
const (
	CodeInvalidRequest = "invalid_request"
	CodeUnsupported    = "unsupported"
	CodeNotFound       = "not_found"
	CodeUnavailable    = "unavailable"
	CodeConflict       = "conflict"
	CodeInternal       = "internal"
)

// Frame is the union envelope used for decoding; the typed builders below
// produce the exact outbound shapes.
type Frame struct {
	V      int             `json:"v"`
	Type   string          `json:"type"`
	ID     string          `json:"id"`
	Op     string          `json:"op"`
	Params json.RawMessage `json:"params"`
	OK     *bool           `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  *ErrorBody      `json:"error"`

	Subscription string          `json:"subscription"`
	Event        json.RawMessage `json:"event"`
}

// RequestFrame is a decoded Hub request.
type RequestFrame struct {
	ID     string
	Op     string
	Params json.RawMessage
}

// ErrorBody is the structured failure of a response frame.
type ErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message,omitempty"`
}

// DecodeRequest parses one Hub request frame. Malformed or non-request frames
// return an error and are answered with nothing, matching the Node gateway:
// the envelope has no id to answer to.
func DecodeRequest(raw []byte) (RequestFrame, error) {
	var frame Frame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return RequestFrame{}, err
	}
	if frame.V != ProtocolVersion || frame.Type != "request" {
		return RequestFrame{}, fmt.Errorf("frame is not a v%d request", ProtocolVersion)
	}
	if frame.ID == "" || len(frame.ID) > 128 {
		return RequestFrame{}, fmt.Errorf("invalid request id")
	}
	params := frame.Params
	if len(params) == 0 {
		params = json.RawMessage("{}")
	}
	return RequestFrame{ID: frame.ID, Op: frame.Op, Params: params}, nil
}

// ResponseFrame builds a result or error response.
func ResponseFrame(id string, result any, failure *ErrorBody) map[string]any {
	if failure != nil {
		return map[string]any{"v": ProtocolVersion, "type": "response", "id": id, "ok": false, "error": failure}
	}
	if result == nil {
		result = map[string]any{}
	}
	return map[string]any{"v": ProtocolVersion, "type": "response", "id": id, "ok": true, "result": result}
}

// FailureFrame is a shorthand for error responses.
func FailureFrame(id, code, message string) map[string]any {
	return ResponseFrame(id, nil, &ErrorBody{Code: code, Message: message})
}

// EventFrame builds a connection-level event with an op.
func EventFrame(op string, fields map[string]any) map[string]any {
	event := map[string]any{"v": ProtocolVersion, "type": "event", "op": op}
	for key, value := range fields {
		event[key] = value
	}
	return event
}

// SessionEventFrame delivers one Pi event to one subscription. The Hub's
// device transport demultiplexes these by `op: "session.event"` (the wire
// shape every hub and the frozen legacy gateway speak); the bare
// `{v, type:"event", subscription, event}` shape of spec 62's example is
// silently dropped by the Hub's receive path.
func SessionEventFrame(subscription string, event any) map[string]any {
	return map[string]any{
		"v": ProtocolVersion, "type": "event", "op": "session.event", "subscription": subscription, "event": event,
	}
}

// Param helpers keep the op handlers readable while preserving the exact
// validation the Node gateway performs.

func paramString(params map[string]any, key string, maxLen int, required bool) (string, bool) {
	value, present := params[key]
	if !present || value == nil {
		// An absent optional parameter is the caller's default, not a malformed
		// request: `sessions.list` without a cursor and `session.subscribe`
		// without a terminal stream are the ordinary calls.
		return "", !required
	}
	text, ok := value.(string)
	if !ok || (required && text == "") || len(text) > maxLen {
		return "", false
	}
	return text, true
}

func paramInt(params map[string]any, key string, fallback, min, max int) (int, bool) {
	value, present := params[key]
	if !present || value == nil {
		return fallback, true
	}
	number, ok := value.(float64)
	if !ok || number != float64(int(number)) || int(number) < min || int(number) > max {
		return 0, false
	}
	return int(number), true
}

func decodeParams(raw json.RawMessage) (map[string]any, error) {
	params := map[string]any{}
	if len(raw) == 0 {
		return params, nil
	}
	if err := json.Unmarshal(raw, &params); err != nil {
		return nil, err
	}
	if params == nil {
		params = map[string]any{}
	}
	return params, nil
}
