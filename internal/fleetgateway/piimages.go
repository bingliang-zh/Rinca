// Session image references and the small platform helpers the session catalog
// and the operations handler need (spec 62: "Pi session image previews" — the
// snapshot advertises only `images: [{id}]` references, and the Hub pulls bytes
// through `session.image`; the worker, which owns Pi message content, is the
// authority on those bytes).

package fleetgateway

import (
	"os/exec"
	"regexp"
	"time"
)

const (
	// ImageChunkBytes divides base64 output into chunks that fit the 1 MiB
	// transport limit; it is divisible by 3 so a chunk of base64 stays aligned.
	ImageChunkBytes = 384 * 1024
	// MaxImageBytes is the largest image one preview may serve.
	MaxImageBytes = 8 * 1024 * 1024
)

// ImageID is `<message index>-<part index>-<sha256 of mime+data>`, the opaque
// reference the worker advertises. It never carries a path.
var ImageID = regexp.MustCompile(`^(0|[1-9][0-9]{0,9})-(?:0|[1-9][0-9]{0,9})-[0-9a-f]{64}$`)

// builtinCommandCatalog returns the installed Pi package's own slash-command
// catalog, filtered of the experimental entries the gateway never advertises.
// A Pi installation that does not expose it yields an error, and the session
// then carries the bounded "catalog unavailable" diagnostic instead.
type BuiltinCommand struct {
	Name         string
	Description  string
	ArgumentHint string
}

// hiddenBuiltinCommands are Pi's own experimental entries that stay out of the
// Chat command list.
var hiddenBuiltinCommands = map[string]bool{
	"debug":          true,
	"arminsayshi":    true,
	"dementedelves":  true,
}

// projectBuiltinCommands sanitizes and bounds the catalog the way the Node
// gateway published it.
func projectBuiltinCommands(commands []BuiltinCommand) []map[string]any {
	rows := make([]map[string]any, 0, len(commands))
	for _, command := range commands {
		if command.Name == "" || hiddenBuiltinCommands[command.Name] {
			continue
		}
		row := map[string]any{
			"name":        truncate(command.Name, 128),
			"description": cleanCommandDescription(command.Description),
			"source":      "builtin",
			"status":      "ready",
		}
		if command.ArgumentHint != "" {
			row["argumentHint"] = truncate(command.ArgumentHint, 128)
		}
		rows = append(rows, row)
	}
	return rows
}

// emptyCommandCatalog is the catalog of a session whose Pi built-in list was
// unavailable; the bounded diagnostic is the only difference.
func emptyCommandCatalog() []map[string]any { return []map[string]any{} }

// runTrashCommand moves one session file to the user's trash with the system
// `trash` command, the same tool Pi's own delete uses. Any failure means the
// caller falls back to unlinking exactly that file.
func runTrashCommand(path string) error {
	command := exec.Command("trash", path)
	command.Stdout = nil
	command.Stderr = nil
	done := make(chan error, 1)
	if err := command.Start(); err != nil {
		return err
	}
	go func() { done <- command.Wait() }()
	select {
	case err := <-done:
		return err
	case <-time.After(3 * time.Second):
		_ = command.Process.Kill()
		return errTrashUnavailable
	}
}

var errTrashUnavailable = errTrash("trash command unavailable")

type errTrash string

func (e errTrash) Error() string { return string(e) }
