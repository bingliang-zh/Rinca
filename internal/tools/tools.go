//go:build tools

// Package tools pins the code generators used by `buf generate` so their
// versions live in go.mod/go.sum instead of depending on a developer PATH.
package tools

import (
	_ "connectrpc.com/connect/cmd/protoc-gen-connect-go"
	_ "google.golang.org/protobuf/cmd/protoc-gen-go"
)
