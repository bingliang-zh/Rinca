// The published Gateway release layout, as the Go gateway defines it.
//
// This is the one authoritative inventory of everything a Hub ships to a
// gateway after the Go rewrite (spec 63): the gateway programs (one Go binary
// per supported platform), the unchanged Node Pi worker sidecar program files,
// the Node Pi setup program the installer runs after pairing, and the
// installer/launcher scripts. The Hub builds its download archive and
// the gateway revision digest from these lists and publishes both in
// `GET /downloads/fleet-gateway/manifest.json`; `hub-fleet-gateway upgrade`
// consumes the same layout.
//
// The revision digest keeps the identifier already on the wire, `sha256-layout-v1`:
// over every manifest member, feed `SHA-256(tar name) || ':' || SHA-256(content)`
// into one SHA-256. A missing member makes the digest null, so a half-installed
// gateway or a half-deployed Hub never claims to be current.

package fleetgateway

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// SidecarProgramFiles are the Node Pi worker files. They ship unchanged inside
// the published layout and are the only Node files the Go gateway consumes:
// the Go gateway launches them through the user's node and never rewrites them.
var SidecarProgramFiles = []string{
	"pi-images.js",
	"pi-native-worker.mjs",
	"pi-path.mjs",
	"pi-reply.js",
	"pi-transcript-sync.js",
	"pi-ui-component.js",
	"pi-ui-dialogs.js",
}

// InstallerFiles are served at the Hub origin and kept at the gateway root.
var InstallerFiles = []string{"connect.ps1", "connect.sh"}

// PiSetupProgramFiles are the Node files the installer runs after pairing to
// import the Hub's model catalog into the user's Pi configuration. They ship in
// `app/` like the worker sidecar files and need only `node:*` builtins, but they
// are not part of the Pi worker program set: the installer runs them, the Go
// gateway never does.
var PiSetupProgramFiles = []string{"pi-provider.js"}

// SupportedPlatforms are the gateway binaries one Hub release publishes.
var SupportedPlatforms = []struct{ GoOS, GoArch string }{
	{"darwin", "arm64"},
	{"darwin", "amd64"},
	{"linux", "arm64"},
	{"linux", "amd64"},
	{"windows", "amd64"},
}

const (
	// RevisionAlgorithm identifies the layout-digest scheme on the wire and in
	// the published manifest (`algorithm` field).
	RevisionAlgorithm = "sha256-layout-v1"
	// ManifestVersion is the published manifest schema version.
	ManifestVersion = 1
	// ArchiveName is the single gateway download: a gzip tar of the whole layout.
	ArchiveName = "hub-fleet-gateway.tar.gz"
	// InstalledBinaryName is the gateway program inside the installation directory.
	InstalledBinaryName = "hub-fleet-gateway"
	// AppDirectory holds the Node Pi worker sidecar files.
	AppDirectory = "app"
)

// ReleaseMember is one manifest entry: the file in the Hub's gateway release
// source tree (`name`), where the gateway keeps it (`installedDirectory`), and
// its archive path and digest member name (`tar`).
type ReleaseMember struct {
	Name               string
	Kind               string // "binary", "sidecar", or "installer"
	InstalledDirectory string
	Tar                string
}

// BinaryReleaseName is the published name of one platform's gateway program.
// Windows binaries carry the executable suffix; the installer renames the
// selected member to `hub-fleet-gateway` inside the gateway directory.
func BinaryReleaseName(goos, goarch string) string {
	name := InstalledBinaryName + "-" + goos + "-" + goarch
	if goos == "windows" {
		name += ".exe"
	}
	return name
}

// ArchiveMembers lists every archive member sorted by tar name, so a Hub and a
// gateway digest the same sequence in the same order.
func ArchiveMembers() []ReleaseMember {
	members := make([]ReleaseMember, 0, len(SidecarProgramFiles)+len(InstallerFiles)+len(SupportedPlatforms)+len(PiSetupProgramFiles))
	for _, file := range SidecarProgramFiles {
		members = append(members, ReleaseMember{
			Name: file, Kind: "sidecar", InstalledDirectory: AppDirectory, Tar: AppDirectory + "/" + file,
		})
	}
	for _, file := range PiSetupProgramFiles {
		members = append(members, ReleaseMember{
			Name: file, Kind: "tool", InstalledDirectory: AppDirectory, Tar: AppDirectory + "/" + file,
		})
	}
	for _, platform := range SupportedPlatforms {
		name := BinaryReleaseName(platform.GoOS, platform.GoArch)
		members = append(members, ReleaseMember{
			Name: name, Kind: "binary", InstalledDirectory: "bin", Tar: "bin/" + name,
		})
	}
	for _, file := range InstallerFiles {
		members = append(members, ReleaseMember{Name: file, Kind: "installer", Tar: file})
	}
	sort.Slice(members, func(i, j int) bool { return members[i].Tar < members[j].Tar })
	return members
}

// FileMode is the installed mode of one manifest member. Gateway programs and
// the POSIX installer are executable; everything else ships as plain data.
func FileMode(name string) os.FileMode {
	switch {
	case name == InstalledBinaryName || strings.HasPrefix(name, InstalledBinaryName+"-"):
		return 0o755
	case name == "connect.sh":
		return 0o755
	default:
		return 0o644
	}
}

// ManifestPath is where a Hub publishes the gateway layout description.
func ManifestPath(origin string) string {
	return strings.TrimRight(origin, "/") + "/downloads/fleet-gateway/manifest.json"
}

// ArchivePath is where a Hub publishes the gateway program archive.
func ArchivePath(origin string) string {
	return strings.TrimRight(origin, "/") + "/downloads/fleet-gateway/" + ArchiveName
}

// Revision computes the `sha256-layout-v1` digest of a release layout. `root`
// is either a gateway installation directory or the Hub's release source tree,
// selected by `layout`: an installation nests sidecar files under `app/` and
// keeps the platform binaries under `bin/`, while the source tree keeps every
// member at the top level. Both digest identical member names, so a Hub and a
// gateway agree on the version of the same program. Each member feeds
// `tar name || ':' || raw SHA-256(content)` into one SHA-256, byte-for-byte the
// input the Node gateway digested, so one Hub-side list can serve both. The
// result is "" (null on the wire) when any member is missing.
func Revision(root, layout string) string {
	if layout != "installed" && layout != "source" {
		return ""
	}
	if layout == "installed" {
		if marker, err := os.ReadFile(filepath.Join(root, "release-revision")); err == nil {
			value := strings.TrimSpace(string(marker))
			if len(value) == 64 {
				if _, err := hex.DecodeString(value); err == nil {
					return value
				}
			}
		}
	}
	digest := sha256.New()
	for _, member := range ArchiveMembers() {
		dir := ""
		if layout == "installed" {
			dir = member.InstalledDirectory
		}
		contents, err := os.ReadFile(filepath.Join(root, dir, member.Name))
		if err != nil {
			return ""
		}
		memberDigest := sha256.Sum256(contents)
		digest.Write([]byte(member.Tar))
		digest.Write([]byte(":"))
		digest.Write(memberDigest[:])
	}
	return hex.EncodeToString(digest.Sum(nil))
}
