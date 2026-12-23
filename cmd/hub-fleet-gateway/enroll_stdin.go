package main

import (
	"io"
	"os"
	"strings"
)

// No stdin token means reuse a stored credential or join in trusted-LAN mode.
func readEnrollmentToken() (string, error) {
	info, err := os.Stdin.Stat()
	if err != nil || info.Mode()&os.ModeCharDevice != 0 {
		return "", nil
	}
	return parseEnrollmentStdin(os.Stdin)
}

func parseEnrollmentStdin(stdin io.Reader) (string, error) {
	contents, err := io.ReadAll(io.LimitReader(stdin, 4096))
	if err != nil {
		return "", err
	}
	// Windows PowerShell 5.1 can prepend a UTF-8 BOM to a native pipe.
	// Ignore only that leading marker; Enroll still validates the token.
	return strings.TrimSpace(strings.TrimPrefix(string(contents), "\ufeff")), nil
}
