package devicecompat

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

func bytesReader(data []byte) *bytes.Reader { return bytes.NewReader(data) }

func mustEncode(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(fmt.Sprintf("devicecompat: unmarshalable value: %v", err))
	}
	return string(encoded)
}

func stringOrEmpty(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	return ""
}

func itoa(value int) string { return fmt.Sprintf("%d", value) }

func replaceAll(text, old, new string) string {
	return strings.ReplaceAll(text, old, new)
}

func joinNamespace(parents []string) string { return strings.Join(parents, ".") }
