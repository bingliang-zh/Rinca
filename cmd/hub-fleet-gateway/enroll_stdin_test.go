package main

import (
	"strings"
	"testing"
)

func TestEnrollmentStdinAcceptsWindowsPowerShellBOM(t *testing.T) {
	token := strings.Repeat("a", 43)
	for label, tc := range map[string]struct{ input, want string }{
		"PowerShell token": {"\ufeff" + token + "\r\n", token},
		"PowerShell empty": {"\ufeff\r\n", ""},
	} {
		t.Run(label, func(t *testing.T) {
			if got, err := parseEnrollmentStdin(strings.NewReader(tc.input)); err != nil || got != tc.want {
				t.Fatalf("stdin token = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}
