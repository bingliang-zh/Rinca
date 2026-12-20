package main

import "testing"

func TestUnattendedControlProbePrefersExplicitSudoRule(t *testing.T) {
	const command = "/usr/bin/systemctl start breeze-tts.service"
	const password = "Sudoers entry:\n    RunAsUsers: ALL\n    Commands:\n        ALL\n"
	const explicit = "Sudoers entry:\n    RunAsUsers: root\n    Options: !authenticate\n    Commands:\n        " + command + "\n"
	for _, test := range []struct {
		name, doc     string
		matched, want bool
	}{
		{"brief command output is inconclusive", command, true, false},
		{"overlapping general permissions do not obscure a named grant", password + explicit, false, true},
		{"a wildcard is not an explicit grant", "Sudoers entry:\n    RunAsUsers: ALL\n    Options: !authenticate\n    Commands:\n        ALL\n", false, false},
		{"concrete negation overrides the allowance", explicit + "Sudoers entry:\n    RunAsUsers: root\n    Options: !authenticate\n    Commands:\n        !" + command, false, false},
		{"an invocation-specific authorized match qualifies", explicit + "    Matched: " + command, true, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := unattendedRule(test.doc, command, test.matched); got != test.want {
				t.Fatalf("got %v, want %v", got, test.want)
			}
		})
	}
}
