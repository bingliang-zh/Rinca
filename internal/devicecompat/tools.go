// Reversible Responses tool dialect boundary; never executes client tools.
//
// The TypeScript original of this file is deploy/engine-compat/tools.ts; the
// two must agree event for event. Numbers are decoded as json.Number so a
// round trip through the translation never rewrites a literal.
package devicecompat

import (
	"encoding/json"
	"fmt"
	"regexp"
)

// Json is one decoded JSON object. Numbers are json.Number.
type Json map[string]any

// Decode parses JSON preserving number literals.
func Decode(data []byte) (Json, error) {
	var value any
	decoder := json.NewDecoder(bytesReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	object, ok := value.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("request body is not a JSON object")
	}
	return object, nil
}

// Encode marshals without rewriting number literals or key order beyond
// Go's deterministic map ordering.
func Encode(value any) ([]byte, error) {
	return json.Marshal(value)
}

// ToolRequestError is a 400 the client caused, not an upstream failure.
type ToolRequestError struct{ Message string }

func (e *ToolRequestError) Error() string { return e.Message }

func fail(message string) error { return &ToolRequestError{Message: message} }

func isObject(value any) (Json, bool) {
	if object, ok := value.(Json); ok {
		return object, true
	}
	object, ok := value.(map[string]any)
	return object, ok
}

func isSearch(value any) bool {
	text, ok := value.(string)
	return ok && (text == "web_search" || len(text) > len("web_search_") && text[:len("web_search_")] == "web_search_")
}

func deepCopy(value any) any {
	switch typed := value.(type) {
	case Json:
		out := Json{}
		for key, item := range typed {
			out[key] = deepCopy(item)
		}
		return out
	case map[string]any:
		out := Json{}
		for key, item := range typed {
			out[key] = deepCopy(item)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for index, item := range typed {
			out[index] = deepCopy(item)
		}
		return out
	default:
		return value
	}
}

// Hosted search is executed by Codex through Hub standalone search, not engines.
func dropHostedSearch(request Json) (Json, error) {
	var filter func(raw any, depth int) ([]any, error)
	filter = func(raw any, depth int) ([]any, error) {
		if depth > 16 {
			return nil, fail("Tool namespace nesting exceeds 16 levels")
		}
		object, ok := isObject(raw)
		if !ok {
			return []any{raw}, nil
		}
		if isSearch(object["type"]) {
			return nil, nil
		}
		if object["type"] == "namespace" {
			if tools, ok := object["tools"].([]any); ok {
				var kept []any
				for _, child := range tools {
					filtered, err := filter(child, depth+1)
					if err != nil {
						return nil, err
					}
					kept = append(kept, filtered...)
				}
				if len(kept) == 0 {
					return nil, nil
				}
				clone := deepCopy(object).(Json)
				clone["tools"] = kept
				return []any{clone}, nil
			}
		}
		return []any{raw}, nil
	}
	body := deepCopy(request).(Json)
	if tools, ok := body["tools"].([]any); ok {
		var kept []any
		for _, raw := range tools {
			filtered, err := filter(raw, 0)
			if err != nil {
				return nil, err
			}
			kept = append(kept, filtered...)
		}
		body["tools"] = kept
	}
	if choice, ok := isObject(body["tool_choice"]); ok {
		if isSearch(choice["type"]) {
			body["tool_choice"] = "auto"
		} else if choice["type"] == "allowed_tools" {
			if tools, ok := choice["tools"].([]any); ok {
				var kept []any
				for _, raw := range tools {
					filtered, err := filter(raw, 0)
					if err != nil {
						return nil, err
					}
					kept = append(kept, filtered...)
				}
				if len(kept) == 0 {
					body["tool_choice"] = "auto"
				} else {
					clone := deepCopy(choice).(Json)
					clone["tools"] = kept
					body["tool_choice"] = clone
				}
			}
		}
	}
	if tools, ok := body["tools"].([]any); ok && len(tools) == 0 && body["tool_choice"] == "required" {
		body["tool_choice"] = "auto"
	}
	return body, nil
}

// DialectMap carries one request's reversible tool-name translations.
type DialectMap struct {
	Namespaces    map[string][2]string
	Names         map[string]string
	CustomNames   map[string]bool
	CallNames     map[string]string
	NextSequence  int
	PublicOptions Json
	Translated    bool
}

func newDialectMap() *DialectMap {
	return &DialectMap{
		Namespaces:    map[string][2]string{},
		Names:         map[string]string{},
		CustomNames:   map[string]bool{},
		CallNames:     map[string]string{},
		PublicOptions: Json{},
	}
}

var wireNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func identity(name, namespace string) string {
	if namespace == "" {
		return mustEncode([]any{nil, name})
	}
	return mustEncode([]any{namespace, name})
}

func internalName(name, namespace string) (string, error) {
	wire := name
	if namespace != "" {
		wire = replaceAll(namespace, ".", "__") + "__" + name
	}
	if !wireNamePattern.MatchString(wire) {
		return "", fail(fmt.Sprintf("Invalid engine tool name: %s", wire))
	}
	return wire, nil
}

func register(map_ *DialectMap, name, namespace string, custom bool) (string, error) {
	wire, err := internalName(name, namespace)
	if err != nil {
		return "", err
	}
	if previous, ok := map_.Names[wire]; ok && previous != name {
		return "", fail("Tool name mapping collision")
	}
	if split, ok := map_.Namespaces[wire]; ok && (split[0] != namespace || split[1] != name) {
		return "", fail("Tool name mapping collision")
	}
	map_.Names[wire] = name
	if namespace != "" {
		map_.Namespaces[wire] = [2]string{namespace, name}
	}
	if custom {
		map_.CustomNames[wire] = true
	}
	return wire, nil
}

func inputString(value any) (string, error) {
	text, ok := value.(string)
	if !ok {
		return "", fail("Custom tool input must be a string")
	}
	return text, nil
}

func decodeInput(value any) (string, error) {
	if text, ok := value.(string); ok {
		var parsed any
		decoder := json.NewDecoder(bytesReader([]byte(text)))
		decoder.UseNumber()
		if decoder.Decode(&parsed) == nil {
			if object, ok := isObject(parsed); ok {
				if input, ok := object["input"].(string); ok {
					return input, nil
				}
			}
		}
	}
	return "", fmt.Errorf("Invalid custom tool input envelope from engine")
}

// AdaptFunctionOnlyResponses flattens namespace and custom tools into plain
// function tools the engine can consume, recording the reverse mapping.
func AdaptFunctionOnlyResponses(request Json, map_ *DialectMap) (Json, error) {
	map_.Translated = true
	body := deepCopy(request).(Json)
	declared := map[string]bool{}
	for _, key := range []string{"tools", "tool_choice", "parallel_tool_calls"} {
		if raw, ok := request[key]; ok {
			map_.PublicOptions[key] = deepCopy(raw)
		}
	}
	var flatten func(raw any, parents []string, descriptions []string) ([]any, error)
	flatten = func(raw any, parents []string, descriptions []string) ([]any, error) {
		tool, ok := isObject(raw)
		if !ok {
			return nil, fail("Each tool must be an object")
		}
		if len(parents) > 16 {
			return nil, fail("Tool namespace nesting exceeds 16 levels")
		}
		toolType, _ := tool["type"].(string)
		if toolType == "namespace" {
			name, _ := tool["name"].(string)
			children, isArray := tool["tools"].([]any)
			if name == "" || !isArray {
				return nil, fail("Invalid namespace tool")
			}
			var out []any
			for _, child := range children {
				flat, err := flatten(child, append(parents, name), append(descriptions, stringOrEmpty(tool["description"])))
				if err != nil {
					return nil, err
				}
				out = append(out, flat...)
			}
			return out, nil
		}
		if toolType != "function" && toolType != "custom" {
			return nil, fail(fmt.Sprintf("Unsupported tool type: %s", toolType))
		}
		name, _ := tool["name"].(string)
		if name == "" {
			return nil, fail("Tool name must be a non-empty string")
		}
		namespace := ""
		if len(parents) > 0 {
			namespace = joinNamespace(parents)
		}
		key := identity(name, namespace)
		if declared[key] {
			return nil, fail(fmt.Sprintf("Duplicate tool: %s", name))
		}
		declared[key] = true
		wire, err := register(map_, name, namespace, toolType == "custom")
		if err != nil {
			return nil, err
		}
		originalName := name
		if namespace != "" {
			originalName = namespace + "." + name
		}
		description := ""
		if wire != name {
			description = "Original tool: " + originalName
		}
		for _, text := range descriptions {
			if text != "" {
				if description != "" {
					description += "\n"
				}
				description += text
			}
		}
		if rawDescription, ok := tool["description"]; ok {
			if text, ok := rawDescription.(string); ok && text != "" {
				if description != "" {
					description += "\n"
				}
				description += text
			}
		}
		if toolType == "function" {
			clone := deepCopy(tool).(Json)
			clone["name"] = wire
			if description != "" {
				clone["description"] = description
			} else {
				delete(clone, "description")
			}
			return []any{clone}, nil
		}
		for key := range tool {
			if key == "type" || key == "name" || key == "description" || key == "format" {
				continue
			}
			if tool[key] != nil {
				return nil, fail("Unsupported custom tool option")
			}
		}
		formatNote := ""
		if format, ok := tool["format"]; ok && format != nil {
			formatNote = "\nRequired input format (apply to the input string): " + mustEncode(format)
		}
		return []any{Json{
			"type":        "function",
			"name":        wire,
			"description": description + formatNote,
			"parameters": Json{
				"type": "object",
				"properties": Json{
					"input": Json{"type": "string", "description": "The exact free-form input for this tool."},
				},
				"required":             []any{"input"},
				"additionalProperties": false,
			},
		}}, nil
	}
	if raw, ok := body["tools"]; ok {
		tools, isArray := raw.([]any)
		if !isArray {
			return nil, fail("tools must be an array")
		}
		var out []any
		for _, item := range tools {
			flat, err := flatten(item, nil, nil)
			if err != nil {
				return nil, err
			}
			out = append(out, flat...)
		}
		body["tools"] = out
	}
	if input, ok := body["input"].([]any); ok {
		for index, raw := range input {
			object, isObj := isObject(raw)
			if !isObj {
				continue
			}
			// Codex injects goal context independently of any tool invocation.
			rawType, _ := object["type"].(string)
			if rawType == "function_call_output" && object["namespace"] == "agent" &&
				object["name"] == "goal_objective" && object["call_id"] == nil {
				if output, ok := object["output"].(string); ok {
					input[index] = Json{"type": "message", "role": "user",
						"content": []any{Json{"type": "input_text", "text": output}}}
					continue
				}
			}
			if rawType == "custom_tool_call_output" {
				clone := deepCopy(object).(Json)
				clone["type"] = "function_call_output"
				input[index] = clone
				continue
			}
			if rawType != "function_call" && rawType != "custom_tool_call" {
				if rawType != "" && callSuffixPattern.MatchString(rawType) && rawType != "function_call_output" {
					return nil, fail(fmt.Sprintf("Unsupported history tool type: %s", rawType))
				}
				continue
			}
			name, ok := object["name"].(string)
			if !ok {
				return nil, fail("Tool call name is required")
			}
			namespace := ""
			if ns, ok := object["namespace"].(string); ok {
				namespace = ns
			}
			wire, err := register(map_, name, namespace, rawType == "custom_tool_call")
			if err != nil {
				return nil, err
			}
			if rawType == "custom_tool_call" {
				text, err := inputString(object["input"])
				if err != nil {
					return nil, err
				}
				clone := deepCopy(object).(Json)
				clone["type"] = "function_call"
				clone["name"] = wire
				clone["arguments"] = mustEncode(Json{"input": text})
				delete(clone, "input")
				if _, ok := clone["namespace"]; ok {
					delete(clone, "namespace")
				}
				input[index] = clone
			} else {
				clone := deepCopy(object).(Json)
				clone["name"] = wire
				input[index] = clone
			}
		}
		body["input"] = input
	}
	if choice, ok := isObject(body["tool_choice"]); ok {
		adapted, err := adaptChoice(map_, choice, declared)
		if err != nil {
			return nil, err
		}
		body["tool_choice"] = adapted
	} else if raw, ok := body["tool_choice"]; ok {
		text, _ := raw.(string)
		if text != "auto" && text != "none" && text != "required" {
			return nil, fail("Invalid tool_choice")
		}
	}
	return body, nil
}

var callSuffixPattern = regexp.MustCompile(`_call(?:_output)?$`)

func adaptChoice(map_ *DialectMap, raw Json, declared map[string]bool) (any, error) {
	choiceType, _ := raw["type"].(string)
	if choiceType == "allowed_tools" {
		tools, isArray := raw["tools"].([]any)
		mode, _ := raw["mode"].(string)
		if !isArray || (mode != "auto" && mode != "required") {
			return nil, fail("Invalid allowed_tools choice")
		}
		clone := deepCopy(raw).(Json)
		out := make([]any, 0, len(tools))
		for _, item := range tools {
			object, ok := isObject(item)
			if !ok {
				return nil, fail("Invalid allowed_tools choice")
			}
			adapted, err := adaptChoice(map_, object, declared)
			if err != nil {
				return nil, err
			}
			out = append(out, adapted)
		}
		clone["tools"] = out
		return clone, nil
	}
	if choiceType != "function" && choiceType != "custom" {
		return nil, fail("Unsupported tool_choice")
	}
	name, ok := raw["name"].(string)
	if !ok || name == "" {
		return nil, fail("Unsupported tool_choice")
	}
	namespace := ""
	if ns, ok := raw["namespace"].(string); ok {
		namespace = ns
	}
	if !declared[identity(name, namespace)] {
		return nil, fail(fmt.Sprintf("tool_choice references undeclared tool: %s", name))
	}
	wire, err := internalName(name, namespace)
	if err != nil {
		return nil, err
	}
	clone := deepCopy(raw).(Json)
	clone["type"] = "function"
	clone["name"] = wire
	if _, ok := clone["namespace"]; ok {
		delete(clone, "namespace")
	}
	return clone, nil
}

func outputItem(raw any, map_ *DialectMap, partial bool) (any, error) {
	object, ok := isObject(raw)
	if !ok {
		return raw, nil
	}
	objectType, _ := object["type"].(string)
	if objectType != "function_call" {
		return raw, nil
	}
	name, ok := object["name"].(string)
	if !ok {
		return raw, nil
	}
	item := deepCopy(object).(Json)
	if map_.Translated {
		if _, known := map_.Names[name]; !known {
			return nil, fmt.Errorf("Engine returned an undeclared function call")
		}
	}
	if map_.CustomNames[name] {
		delete(item, "type")
		item["type"] = "custom_tool_call"
		if partial {
			item["input"] = ""
			delete(item, "arguments")
		} else {
			input, err := decodeInput(item["arguments"])
			if err != nil {
				return nil, err
			}
			delete(item, "arguments")
			item["input"] = input
		}
	}
	if split, ok := map_.Namespaces[name]; ok {
		item["namespace"] = split[0]
		item["name"] = split[1]
	} else if original, ok := map_.Names[name]; ok {
		item["name"] = original
	}
	return item, nil
}

// AdaptResponsesResult restores public shapes on the way back to the client.
func AdaptResponsesResult(payload Json, map_ *DialectMap) (Json, error) {
	result := deepCopy(payload).(Json)
	if output, ok := payload["output"].([]any); ok {
		restored := make([]any, 0, len(output))
		for _, item := range output {
			adapted, err := outputItem(item, map_, false)
			if err != nil {
				return nil, err
			}
			restored = append(restored, adapted)
		}
		result["output"] = restored
	}
	for key, value := range map_.PublicOptions {
		if _, ok := result[key]; ok {
			result[key] = value
		}
	}
	return result, nil
}

func translateSseEvent(eventName, data string, map_ *DialectMap) ([][2]string, error) {
	if data == "" || data == "[DONE]" {
		return [][2]string{{eventName, data}}, nil
	}
	var event Json
	decoder := json.NewDecoder(bytesReader([]byte(data)))
	decoder.UseNumber()
	if decoder.Decode(&event) != nil {
		return [][2]string{{eventName, data}}, nil
	}
	name := eventName
	if name == "" {
		name = stringOrEmpty(event["type"])
	}
	if name == "response.output_item.added" || name == "response.output_item.done" {
		if item, ok := isObject(event["item"]); ok {
			itemType, _ := item["type"].(string)
			itemName, hasName := item["name"].(string)
			itemID, hasID := item["id"].(string)
			if itemType == "function_call" && hasName && hasID {
				map_.CallNames[itemID] = itemName
			}
			if _, present := event["item"]; present {
				adapted, err := outputItem(item, map_, name == "response.output_item.added")
				if err != nil {
					return nil, err
				}
				event["item"] = adapted
			}
		}
	} else if name == "response.function_call_arguments.delta" || name == "response.function_call_arguments.done" {
		call, ok := map_.CallNames[stringOrEmpty(event["item_id"])]
		if !ok || !map_.CustomNames[call] {
			return [][2]string{{eventName, data}}, nil
		}
		if len(name) > 6 && name[len(name)-6:] == ".delta" {
			return nil, nil
		}
		input, err := decodeInput(event["arguments"])
		if err != nil {
			return nil, err
		}
		coordinates := deepCopy(event).(Json)
		delete(coordinates, "arguments")
		delta := deepCopy(coordinates).(Json)
		delta["type"] = "response.custom_tool_call_input.delta"
		delta["delta"] = input
		done := deepCopy(coordinates).(Json)
		done["type"] = "response.custom_tool_call_input.done"
		done["input"] = input
		return [][2]string{
			{stringOrEmpty(delta["type"]), mustEncode(delta)},
			{stringOrEmpty(done["type"]), mustEncode(done)},
		}, nil
	} else if response, ok := isObject(event["response"]); ok {
		adapted, err := AdaptResponsesResult(response, map_)
		if err != nil {
			return nil, err
		}
		event["response"] = adapted
	}
	finalType := stringOrEmpty(event["type"])
	if finalType == "" {
		finalType = name
	}
	return [][2]string{{finalType, mustEncode(event)}}, nil
}

// AdaptSseEvent filters and expands one event; filtering requires a fresh
// monotonic public sequence.
func AdaptSseEvent(eventName, data string, map_ *DialectMap) ([][2]string, error) {
	if !map_.Translated {
		return [][2]string{{eventName, data}}, nil
	}
	translated, err := translateSseEvent(eventName, data, map_)
	if err != nil {
		return nil, err
	}
	out := make([][2]string, 0, len(translated))
	for _, pair := range translated {
		name, text := pair[0], pair[1]
		if text == "" || text == "[DONE]" {
			out = append(out, [2]string{name, text})
			continue
		}
		var event Json
		decoder := json.NewDecoder(bytesReader([]byte(text)))
		decoder.UseNumber()
		if decoder.Decode(&event) != nil {
			out = append(out, [2]string{name, text})
			continue
		}
		event["sequence_number"] = json.Number(itoa(map_.NextSequence))
		map_.NextSequence++
		out = append(out, [2]string{name, mustEncode(event)})
	}
	return out, nil
}
