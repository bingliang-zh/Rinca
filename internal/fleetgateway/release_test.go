package fleetgateway

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// TestReleaseInventorySidecarFiles pins the contract of spec 63: the Node side
// of the gateway is exactly the unchanged Pi worker program files. Adding,
// removing or renaming a sidecar file is a release-layout decision, so it has
// to be visible as a failing test here.
func TestReleaseInventorySidecarFiles(t *testing.T) {
	want := []string{
		"pi-images.js",
		"pi-native-worker.mjs",
		"pi-path.mjs",
		"pi-reply.js",
		"pi-transcript-sync.js",
		"pi-ui-component.js",
		"pi-ui-dialogs.js",
	}
	if !slices.Equal(SidecarProgramFiles, want) {
		t.Fatalf("sidecar inventory changed: %v", SidecarProgramFiles)
	}
	sidecars := 0
	for _, member := range ArchiveMembers() {
		if member.Kind != "sidecar" {
			continue
		}
		sidecars++
		if !slices.Contains(want, member.Name) {
			t.Errorf("unexpected sidecar member %s", member.Name)
		}
		if member.InstalledDirectory != AppDirectory {
			t.Errorf("sidecar %s installs to %q, want %q", member.Name, member.InstalledDirectory, AppDirectory)
		}
		if member.Tar != AppDirectory+"/"+member.Name {
			t.Errorf("sidecar %s tar name %q", member.Name, member.Tar)
		}
	}
	if sidecars != len(want) {
		t.Fatalf("the release digests %d sidecar files, want %d", sidecars, len(want))
	}
}

func TestArchiveMembersAreSortedAndComplete(t *testing.T) {
	members := ArchiveMembers()
	if len(members) != len(SidecarProgramFiles)+len(PiSetupProgramFiles)+len(InstallerFiles)+len(SupportedPlatforms) {
		t.Fatalf("member count %d", len(members))
	}
	// The Pi setup program ships in `app/` like the sidecar files but under its
	// own kind, so the sidecar inventory above stays worded as the Pi worker set.
	for _, file := range PiSetupProgramFiles {
		found := false
		for _, member := range members {
			if member.Name != file {
				continue
			}
			found = true
			if member.Kind != "tool" || member.InstalledDirectory != AppDirectory || member.Tar != AppDirectory+"/"+file {
				t.Errorf("Pi setup member %s is %s/%q/%q", file, member.Kind, member.InstalledDirectory, member.Tar)
			}
		}
		if !found {
			t.Errorf("the release does not publish the Pi setup program %s", file)
		}
	}
	if !slices.IsSortedFunc(members, func(a, b ReleaseMember) int { return strings.Compare(a.Tar, b.Tar) }) {
		t.Error("archive members are not sorted by tar name")
	}
	for _, platform := range SupportedPlatforms {
		name := BinaryReleaseName(platform.GoOS, platform.GoArch)
		if !slices.ContainsFunc(members, func(m ReleaseMember) bool { return m.Name == name }) {
			t.Errorf("release publishes no %s binary", name)
		}
	}
	if !strings.HasSuffix(BinaryReleaseName("windows", "amd64"), ".exe") {
		t.Error("windows binary needs the executable suffix")
	}
	if strings.HasSuffix(BinaryReleaseName("linux", "amd64"), ".exe") {
		t.Error("POSIX binaries carry no executable suffix")
	}
	if FileMode(InstalledBinaryName) != 0o755 || FileMode("connect.sh") != 0o755 || FileMode("pi-reply.js") != 0o644 {
		t.Error("unexpected file modes")
	}
}

// writeLayoutSource lays out a flat release source tree where every member
// file holds the given content, so a digest is reproducible by hand.
func writeLayoutSource(t *testing.T, root, content string) {
	t.Helper()
	for _, member := range ArchiveMembers() {
		path := filepath.Join(root, member.Name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// TestRevisionMatchesTheCrossLanguageVector replays a fixed sha256-layout-v1
// vector. The retired Node gateway fed `SHA-256(tar name) || ':' ||
// SHA-256(content)` (raw digest bytes) into one SHA-256 in sorted tar-name
// order; the vector below is that input for a layout where every member holds
// the single byte "x", computed independently of this package.
func TestRevisionMatchesTheCrossLanguageVector(t *testing.T) {
	root := t.TempDir()
	writeLayoutSource(t, root, "x")
	const want = "aa450310d2f5a88c9ba33177614aa485dc564b97a75c7e68c34583cb0c72db46"
	if got := Revision(root, "source"); got != want {
		t.Fatalf("revision = %s, want the cross-language vector %s", got, want)
	}
}

// TestRevisionCoversEveryMember proves the digest covers every member: a byte
// changed in any one of them changes the digest, and a missing member nulls it,
// so a half-installed gateway never claims to be current.
func TestRevisionCoversEveryMember(t *testing.T) {
	root := t.TempDir()
	writeLayoutSource(t, root, "content")
	base := Revision(root, "source")
	if len(base) != 64 {
		t.Fatalf("revision is not a sha256 hex digest: %q", base)
	}
	if Revision(root, "installed") != "" {
		t.Fatal("the installed layout must not digest the flat source tree")
	}
	installed := t.TempDir()
	for _, member := range ArchiveMembers() {
		path := filepath.Join(installed, member.InstalledDirectory, member.Name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("content"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if Revision(installed, "installed") != base {
		t.Fatal("the installed layout and the release source tree must digest identically")
	}
	for _, member := range ArchiveMembers() {
		path := filepath.Join(root, member.Name)
		contents, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, append(contents, '!'), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := Revision(root, "source"); got == base {
			t.Fatalf("digest ignored a change to %s", member.Name)
		}
		if err := os.WriteFile(path, contents, 0o600); err != nil {
			t.Fatal(err)
		}
		if got := os.Remove(path); got != nil {
			t.Fatal(got)
		}
		if result := Revision(root, "source"); result != "" {
			t.Fatalf("missing %s must null the digest, got %q", member.Name, result)
		}
		if err := os.WriteFile(path, contents, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if Revision(root, "source") != base {
		t.Fatal("digest drifted after restoring every member")
	}
}
