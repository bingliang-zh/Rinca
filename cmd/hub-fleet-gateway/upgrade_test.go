// `hub-fleet-gateway upgrade` verification (spec 63): the Hub publishes one
// manifest plus one gzip tar of the whole layout, and the Gateway verifies the
// archive and every member before a byte of the installation changes. The
// fixtures here build that release with archive/tar and compress/gzip from the
// inventory in internal/fleetgateway/release.go, so these tests pin the exact
// published member names, the sha256-layout-v1 revision, and the abort and
// swap semantics around it.

package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"testing"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/fleetgateway"
)

// publishedRelease is what a Hub serves under /downloads/fleet-gateway: one
// archive plus the manifest that describes it. Both are mutable so a test can
// tamper with one and keep the other authoritative.
type publishedRelease struct {
	Members  map[string][]byte // by tar name
	Archive  []byte
	Manifest map[string]any
}

// newRelease packs one payload per published member into the gzip tar the Hub
// publishes, with the manifest schema the Go gateway consumes. The published
// revision is the sha256-layout-v1 digest of the same contents.
func newRelease(t *testing.T, payload string) *publishedRelease {
	t.Helper()
	return newReleaseWith(t, func(fleetgateway.ReleaseMember) string { return payload })
}

// newReleaseWith builds the same release with per-member content, so one member
// can be substituted without changing the published digests.
func newReleaseWith(t *testing.T, contentFor func(member fleetgateway.ReleaseMember) string) *publishedRelease {
	t.Helper()
	release := &publishedRelease{Members: map[string][]byte{}}
	tarball := new(bytes.Buffer)
	for _, member := range fleetgateway.ArchiveMembers() {
		release.Members[member.Tar] = []byte(contentFor(member))
	}
	// Members are packed in the published (tar-name sorted) order.
	archive := tar.NewWriter(tarball)
	for _, member := range fleetgateway.ArchiveMembers() {
		contents := release.Members[member.Tar]
		if err := archive.WriteHeader(&tar.Header{
			Name: member.Tar, Mode: int64(fleetgateway.FileMode(member.Name)),
			Size: int64(len(contents)), Format: tar.FormatGNU,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(contents); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	gzipped := new(bytes.Buffer)
	writer := gzip.NewWriter(gzipped)
	if _, err := writer.Write(tarball.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	release.Archive = gzipped.Bytes()

	// The revision a Hub publishes is the digest of its release source tree,
	// where every member sits at the top level under its published name.
	source := t.TempDir()
	entries := make([]any, 0, len(release.Members))
	for _, member := range fleetgateway.ArchiveMembers() {
		contents := release.Members[member.Tar]
		if err := os.WriteFile(filepath.Join(source, member.Name), contents, 0o600); err != nil {
			t.Fatal(err)
		}
		entries = append(entries, map[string]any{
			"name": member.Tar, "size": len(contents), "sha256": hexDigestBytes(contents),
		})
	}
	release.Manifest = map[string]any{
		"version":   fleetgateway.ManifestVersion,
		"algorithm": fleetgateway.RevisionAlgorithm,
		"revision":  fleetgateway.Revision(source, "source"),
		"archive": map[string]any{
			"name": fleetgateway.ArchiveName,
			// The manifest publishes the archive as an origin-relative path
			// under the Hub download route; the Gateway appends it to the
			// origin it fetched the manifest from.
			"download": fleetgateway.ArchivePath(""),
			"size":     len(release.Archive),
			"sha256":   hexDigestBytes(release.Archive),
		},
		"members": entries,
	}
	return release
}

// rebuildArchive repacks the current member contents — including any member
// the manifest does not publish — and re-seals the manifest's own archive
// digest, so the archive is authentic and only the deliberate mismatch remains.
func (r *publishedRelease) rebuildArchive(t *testing.T) {
	t.Helper()
	tarball := new(bytes.Buffer)
	archive := tar.NewWriter(tarball)
	var names []string
	for name := range r.Members {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		contents := r.Members[name]
		if err := archive.WriteHeader(&tar.Header{
			Name: name, Mode: 0o644, Size: int64(len(contents)), Format: tar.FormatGNU,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(contents); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	gzipped := new(bytes.Buffer)
	writer := gzip.NewWriter(gzipped)
	if _, err := writer.Write(tarball.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	r.Archive = gzipped.Bytes()
	r.sealArchive()
}

// sealArchive publishes the current archive bytes as the manifest's archive
// entry, so an archive-level tamper must be applied after it.
func (r *publishedRelease) sealArchive() {
	r.Manifest["archive"] = map[string]any{
		"name":     fleetgateway.ArchiveName,
		"download": fleetgateway.ArchivePath(""),
		"size":     len(r.Archive),
		"sha256":   hexDigestBytes(r.Archive),
	}
}

// tamper swaps one member's bytes and keeps the published digests, so the
// download no longer matches the manifest.
func (r *publishedRelease) tamper(t *testing.T, tarName, contents string) {
	t.Helper()
	r.Members[tarName] = []byte(contents)
	r.rebuildArchive(t)
}

// dropMember removes one member from the archive while the manifest still
// publishes it: a Hub that shipped less than it described.
func (r *publishedRelease) dropMember(t *testing.T, tarName string) {
	t.Helper()
	delete(r.Members, tarName)
	r.rebuildArchive(t)
}

// serve publishes this release from an in-process Hub.
func (r *publishedRelease) serve(t *testing.T) *httptest.Server {
	t.Helper()
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/downloads/fleet-gateway/manifest.json":
			manifest, err := json.Marshal(r.Manifest)
			if err != nil {
				t.Fatal(err)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(manifest)
		case "/downloads/fleet-gateway/" + fleetgateway.ArchiveName:
			_, _ = w.Write(r.Archive)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(hub.Close)
	return hub
}

func hexDigestBytes(contents []byte) string {
	digest := sha256.Sum256(contents)
	return hex.EncodeToString(digest[:])
}

// installRelease lays out a complete previous release under the state
// directory: sidecar files in app/, this platform's program in bin/, and the
// installer copies at the gateway root.
func installRelease(t *testing.T, state *State, tag string) {
	t.Helper()
	for _, member := range fleetgateway.ArchiveMembers() {
		path := filepath.Join(state.Home, member.InstalledDirectory, member.Name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		// The installer copies and the programs live where the inventory says.
		if err := os.WriteFile(path, []byte(tag+" "+member.Tar), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(state.AppDirectory, "node_modules", "pi-goal-x"), 0o700); err != nil {
		t.Fatal(err)
	}
	dependencies := filepath.Join(state.AppDirectory, "node_modules", "pi-goal-x", "package.json")
	if err := os.WriteFile(dependencies, []byte(`{"name":"pi-goal-x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
}

// installedLayout reads back every member the installed layout should carry.
func installedLayout(t *testing.T, state *State) map[string]string {
	t.Helper()
	installed := map[string]string{}
	for _, member := range fleetgateway.ArchiveMembers() {
		path := filepath.Join(state.Home, member.InstalledDirectory, member.Name)
		contents, err := os.ReadFile(path)
		if err != nil {
			installed[member.Tar] = ""
			continue
		}
		installed[member.Tar] = string(contents)
	}
	return installed
}

func mustRead(t *testing.T, path string) string {
	t.Helper()
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(contents)
}

// TestUpgradeSwapsInPublishedRelease is the happy path through the subcommand:
// the Hub publishes a newer revision, the Gateway verifies the archive and
// every member, replaces the sidecar tree as a unit while the npm-installed
// dependencies move with it, replaces this platform's program under its
// published member name, and the installed layout then digests to exactly the
// revision the Hub published.
func TestUpgradeSwapsInPublishedRelease(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	displaced := mustRead(t, filepath.Join(state.BinaryDirectory(),
		fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH)))

	revision, err := applyUpgrade(state, hub.URL)
	if err != nil {
		t.Fatalf("applyUpgrade: %v", err)
	}
	published, _ := release.Manifest["revision"].(string)
	if published == "" || revision != published {
		t.Fatalf("reported revision = %q, want the published %q", revision, published)
	}
	if got := fleetgateway.Revision(state.Home, "installed"); got != published {
		t.Fatalf("installed layout digests to %q, want the published revision %q", got, published)
	}
	for _, member := range fleetgateway.ArchiveMembers() {
		path := filepath.Join(state.Home, member.InstalledDirectory, member.Name)
		if got := mustRead(t, path); got != string(release.Members[member.Tar]) {
			t.Errorf("%s holds %q, want the published content", member.Tar, got)
		}
	}
	// Installed modes are the published ones: programs and the POSIX installer
	// run, everything else is plain data.
	for _, member := range fleetgateway.ArchiveMembers() {
		if member.Kind == "binary" && member.Name != fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH) {
			continue
		}
		path := filepath.Join(state.Home, member.InstalledDirectory, member.Name)
		info, err := os.Stat(path)
		if err != nil {
			t.Fatalf("stat %s: %v", member.Tar, err)
		}
		if want := fleetgateway.FileMode(member.Name); info.Mode().Perm() != want {
			t.Errorf("%s mode = %04o, want %04o", member.Tar, info.Mode().Perm(), want)
		}
	}
	// Pi's own dependencies are not shipped: they survive the app/ swap.
	dependencies := filepath.Join(state.AppDirectory, "node_modules", "pi-goal-x", "package.json")
	if got := mustRead(t, dependencies); !strings.Contains(got, "pi-goal-x") {
		t.Errorf("node_modules did not move with the sidecar tree: %q", got)
	}
	// The displaced program is retained for rollback until the service restarts.
	retained := filepath.Join(state.Home, "previous", "bin",
		fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH))
	if got := mustRead(t, retained); got != displaced {
		t.Errorf("retained previous program = %q, want the displaced %q", got, displaced)
	}
	// The move-aside copy of the previous sidecar tree is dropped once the swap
	// took, and no scratch tree is left in the state directory.
	if !directoryExists(filepath.Join(state.Home, "previous", filepath.Base(state.AppDirectory))) {
		t.Error("manual activation must retain its previous sidecar tree")
	}
	for _, scratch := range []string{"pending", "staged"} {
		if directoryExists(filepath.Join(state.Home, scratch)) {
			t.Errorf("upgrade left %s behind", scratch)
		}
	}
	// The upgrade keeps the operator's configuration and credentials.
	if _, err := state.LoadPairings(); err != nil {
		t.Errorf("upgrade disturbed the credentials: %v", err)
	}
}

// TestUpgradeCLIUsesConfiguredHub drives the subcommand itself: with no
// --origin it fetches from the configured Hubs in order, and it keeps working
// configuration and credentials untouched.
func TestUpgradeCLIUsesConfiguredHub(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	if err := state.SaveConfig(Config{Hubs: []Hub{{URL: hub.URL}}}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	if err := upgradeCLI(state, nil); err != nil {
		t.Fatalf("upgradeCLI: %v", err)
	}
	if revision := fleetgateway.Revision(state.Home, "installed"); revision == "" {
		t.Fatal("the installed layout does not digest after the upgrade")
	}
	for _, member := range fleetgateway.ArchiveMembers() {
		if got := installedLayout(t, state)[member.Tar]; got == "" {
			t.Errorf("%s was not installed", member.Tar)
		}
	}
}

// TestUpgradeRejectsTamperedDownload: substituted member content is caught by
// the manifest digest before the installation is touched, so the previous
// layout keeps serving.
func TestUpgradeRejectsTamperedDownload(t *testing.T) {
	for name, tamper := range map[string]func(t *testing.T, release *publishedRelease){
		"member content": func(t *testing.T, release *publishedRelease) {
			release.tamper(t, "app/pi-native-worker.mjs", "console.log('subtled')")
		},
		"member truncated": func(t *testing.T, release *publishedRelease) {
			release.Members["app/pi-reply.js"] = []byte("x")
			release.rebuildArchive(t)
		},
		"member added": func(t *testing.T, release *publishedRelease) {
			release.Members["app/not-published.js"] = []byte("surprise")
			release.rebuildArchive(t)
		},
		"archive checksum": func(t *testing.T, release *publishedRelease) {
			digest := release.Manifest["archive"].(map[string]any)
			digest["sha256"] = hexDigestBytes([]byte("something else"))
		},
		"archive size": func(t *testing.T, release *publishedRelease) {
			digest := release.Manifest["archive"].(map[string]any)
			digest["size"] = len(release.Archive) + 1
		},
		"archive is not gzip": func(t *testing.T, release *publishedRelease) {
			release.Archive = []byte("not a gzip stream at all, but long enough")
		},
	} {
		t.Run(name, func(t *testing.T) {
			release := newRelease(t, "published")
			tamper(t, release)
			hub := release.serve(t)
			state := gatewayState(t)
			installRelease(t, state, "previous")
			before := installedLayout(t, state)

			if _, err := applyUpgrade(state, hub.URL); err == nil {
				t.Fatalf("a tampered %s must abort the upgrade", name)
			} else if !strings.Contains(err.Error(), "Gateway") {
				t.Errorf("unexpected failure: %v", err)
			}
			after := installedLayout(t, state)
			for member, contents := range before {
				if after[member] != contents {
					t.Errorf("%s changed despite the aborted upgrade: %q", member, after[member])
				}
			}
			dependencies := filepath.Join(state.AppDirectory, "node_modules", "pi-goal-x", "package.json")
			if _, err := os.Stat(dependencies); err != nil {
				t.Errorf("an aborted upgrade must leave the installed dependencies in place: %v", err)
			}
			for _, scratch := range []string{"pending", "staged"} {
				if directoryExists(filepath.Join(state.Home, scratch)) {
					t.Errorf("an aborted upgrade left %s behind", scratch)
				}
			}
		})
	}
}

// TestUpgradeAbortsWhenTheInstalledLayoutCannotMatchThePublishedRevision
// proves the reported revision cannot be a lie: when the tree the Gateway ends
// up with cannot digest to what the Hub published, the upgrade is reported as
// failed and the displaced program stays in the installation for rollback.
func TestUpgradeConsumesPlatformTargetedReleaseAndPreservesItsGlobalRevision(t *testing.T) {
	release := newRelease(t, "targeted")
	platform := runtime.GOOS + "-" + runtime.GOARCH
	included := make([]fleetgateway.ReleaseMember, 0)
	for _, member := range fleetgateway.ArchiveMembers() {
		if member.Kind != "binary" || member.Name == fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH) {
			included = append(included, member)
		}
	}
	var tarBytes bytes.Buffer
	archive := tar.NewWriter(&tarBytes)
	for _, member := range included {
		body := release.Members[member.Tar]
		if err := archive.WriteHeader(&tar.Header{Name: member.Tar, Mode: int64(fleetgateway.FileMode(member.Name)), Size: int64(len(body)), Format: tar.FormatGNU}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	var zipped bytes.Buffer
	writer := gzip.NewWriter(&zipped)
	if _, err := writer.Write(tarBytes.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	release.Archive = zipped.Bytes()
	archiveMeta := release.Manifest["archive"].(map[string]any)
	archiveMeta["download"] = fleetgateway.ArchivePath("") + "?platform=" + platform
	archiveMeta["size"] = len(release.Archive)
	archiveMeta["sha256"] = hexDigestBytes(release.Archive)
	includedNames := make([]string, 0, len(included))
	for _, member := range included {
		includedNames = append(includedNames, member.Tar)
	}
	archiveMeta["members"] = includedNames

	hub := release.serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	published, err := applyUpgrade(state, hub.URL)
	if err != nil {
		t.Fatal(err)
	}
	if published != release.Manifest["revision"] {
		t.Fatalf("revision=%s want %v", published, release.Manifest["revision"])
	}
	if got := fleetgateway.Revision(state.Home, "installed"); got != published {
		t.Fatalf("installed revision=%s want %s", got, published)
	}
	for _, member := range fleetgateway.ArchiveMembers() {
		if member.Kind == "binary" && member.Name != fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH) {
			if _, err := os.Stat(filepath.Join(state.BinaryDirectory(), member.Name)); err != nil {
				t.Fatalf("unselected platform binary was not preserved: %s: %v", member.Name, err)
			}
		}
	}
}

func TestUpgradeAbortsWhenTheInstalledLayoutCannotMatchThePublishedRevision(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	installedProgram := filepath.Join(state.BinaryDirectory(),
		fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH))
	displaced := mustRead(t, installedProgram)
	// The installation directory the revision digest reads keeps the previous
	// program, so the swapped-in layout can never digest to what was published.
	t.Setenv("HUB_FLEET_GATEWAY_BIN_DIR", filepath.Join(t.TempDir(), "served-bin"))

	if _, err := applyUpgrade(state, hub.URL); err == nil {
		t.Fatal("an installation that cannot match the published revision must fail the upgrade")
	} else if !strings.Contains(err.Error(), "revision") {
		t.Fatalf("unexpected failure: %v", err)
	}
	if got := mustRead(t, installedProgram); got != displaced {
		t.Errorf("the previous program must survive a failed upgrade: %q", got)
	}
	if got := mustRead(t, filepath.Join(state.AppDirectory, "pi-native-worker.mjs")); !strings.HasPrefix(got, "previous") {
		t.Errorf("the previous worker must survive a failed upgrade: %q", got)
	}
}

func TestUpgradeRollsBackFailedActivation(t *testing.T) {
	hub := newRelease(t, "published").serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	before := fleetgateway.Revision(state.Home, "installed")
	if before == "" {
		t.Fatal("missing old revision")
	}
	attempts, stops := 0, 0
	_, err := applyUpgradeWithService(state, hub.URL, upgradeService{stop: func() error { stops++; return nil }, start: func() error {
		attempts++
		if attempts == 1 {
			return fmt.Errorf("injected service startup failure")
		}
		if got := fleetgateway.Revision(state.Home, "installed"); got != before {
			t.Errorf("restarting mixed layout: %s, want %s", got, before)
		}
		return nil
	}})
	if err == nil || !strings.Contains(err.Error(), "injected service startup failure") || attempts != 2 || stops != 2 {
		t.Fatalf("upgrade = %v, service starts = %d, stops = %d", err, attempts, stops)
	}
	if got := fleetgateway.Revision(state.Home, "installed"); got != before {
		t.Errorf("previous layout not restored: %s", got)
	}
	if _, err := os.Stat(filepath.Join(state.AppDirectory, "node_modules", "pi-goal-x", "package.json")); err != nil {
		t.Fatal(err)
	}
}

func TestUpgradeCommitsOnlyAfterSourceHubReconnects(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	_, err := applyUpgradeWithService(state, hub.URL, upgradeService{waitForHub: true, start: func() error {
		if signal := upgradeConnectionSignal(state.Home, "http://other-hub.example.test"); signal != nil {
			t.Fatal("the wrong pairing can acknowledge an upgrade")
		}
		signal := upgradeConnectionSignal(state.Home, hub.URL)
		if signal == nil {
			t.Fatal("missing readiness request for the source Hub")
		}
		signal()
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"previous", "upgrade.lock"} {
		if _, err := os.Stat(filepath.Join(state.Home, name)); !os.IsNotExist(err) {
			t.Fatalf("successful activation retained %s: %v", name, err)
		}
	}
}

func TestUpgradeRollsBackFailedProgramInstall(t *testing.T) {
	hub := newRelease(t, "published").serve(t)
	state := gatewayState(t)
	installRelease(t, state, "previous")
	bin := filepath.Join(t.TempDir(), "blocked-bin")
	if err := os.WriteFile(bin, []byte("not a directory"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HUB_FLEET_GATEWAY_BIN_DIR", bin)
	if _, err := applyUpgrade(state, hub.URL); err == nil {
		t.Fatal("expected install error")
	}
	if got := mustRead(t, filepath.Join(state.AppDirectory, "pi-native-worker.mjs")); !strings.HasPrefix(got, "previous") {
		t.Errorf("old worker was replaced: %q", got)
	}
}

// TestUpgradeMissingMember: a Hub that publishes less than the manifest lists
// installs nothing, whether the gap is in the archive or in the manifest.
func TestUpgradeMissingMember(t *testing.T) {
	sidecar := fleetgateway.ArchiveMembers()[0]
	t.Run("archive is missing a published member", func(t *testing.T) {
		release := newRelease(t, "published")
		release.dropMember(t, sidecar.Tar)
		hub := release.serve(t)
		state := gatewayState(t)
		installRelease(t, state, "previous")
		_, err := applyUpgrade(state, hub.URL)
		if err == nil {
			t.Fatal("an archive missing a published member must fail the upgrade")
		}
		if !strings.Contains(err.Error(), "member") {
			t.Errorf("unexpected failure: %v", err)
		}
		if got := installedLayout(t, state)[sidecar.Tar]; !strings.HasPrefix(got, "previous") {
			t.Errorf("the previous %s was disturbed: %q", sidecar.Tar, got)
		}
	})
	t.Run("manifest is missing a member entry", func(t *testing.T) {
		release := newRelease(t, "published")
		entries := release.Manifest["members"].([]any)
		kept := make([]any, 0, len(entries)-1)
		for _, entry := range entries {
			if entry.(map[string]any)["name"] != sidecar.Tar {
				kept = append(kept, entry)
			}
		}
		release.Manifest["members"] = kept
		hub := release.serve(t)
		if _, err := applyUpgrade(gatewayState(t), hub.URL); err == nil {
			t.Fatal("an incomplete published layout must fail the upgrade")
		}
	})
}

// TestUpgradeRejectsALayoutItCannotInstall: a Hub that ships a member this
// binary has never heard of is a different release, and neither side may
// half-install the other.
func TestUpgradeRejectsALayoutItCannotInstall(t *testing.T) {
	release := newRelease(t, "published")
	release.Manifest["members"] = append(release.Manifest["members"].([]any),
		map[string]any{"name": "app/pi-newest-thing.js", "size": 3, "sha256": hexDigestBytes([]byte("abc"))})
	release.Members["app/pi-newest-thing.js"] = []byte("abc")
	release.rebuildArchive(t)
	hub := release.serve(t)

	if _, err := applyUpgrade(gatewayState(t), hub.URL); err == nil {
		t.Fatal("a member this Gateway cannot install must fail the upgrade")
	}
}

// TestLoadManifestSchema pins the manifest contract this binary honours,
// straight from internal/fleetgateway/release.go.
func TestLoadManifestSchema(t *testing.T) {
	for name, mutate := range map[string]func(manifest map[string]any){
		"wrong schema version":   func(m map[string]any) { m["version"] = fleetgateway.ManifestVersion + 1 },
		"wrong digest algorithm": func(m map[string]any) { m["algorithm"] = "sha256-layout-v2" },
		"archive without a name": func(m map[string]any) {
			m["archive"].(map[string]any)["name"] = ""
		},
		"archive download outside the origin": func(m map[string]any) {
			m["archive"].(map[string]any)["download"] = "https://elsewhere.example/hub-fleet-gateway.tar.gz"
		},
		"archive without a digest": func(m map[string]any) {
			m["archive"].(map[string]any)["sha256"] = "nope"
		},
		"archive without a size": func(m map[string]any) {
			m["archive"].(map[string]any)["size"] = 0
		},
		"member without a digest": func(m map[string]any) {
			m["members"].([]any)[0].(map[string]any)["sha256"] = "nope"
		},
		"duplicate member entry": func(m map[string]any) {
			m["members"] = append(m["members"].([]any), m["members"].([]any)[0])
		},
	} {
		t.Run(name, func(t *testing.T) {
			release := newRelease(t, "published")
			mutate(release.Manifest)
			path := filepath.Join(t.TempDir(), "manifest.json")
			contents, err := json.Marshal(release.Manifest)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, contents, 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := loadManifest(path); err == nil {
				t.Errorf("loadManifest accepted a manifest with %s", name)
			}
		})
	}
}

// TestUpgradeOriginSelection documents which Hub an upgrade fetches from:
// --origin when given, otherwise the configured Hubs, and nothing at all when
// the Gateway is not enrolled anywhere.
func TestUpgradeOriginSelection(t *testing.T) {
	state := gatewayState(t)
	if _, err := upgradeOrigin(state, nil); err == nil {
		t.Error("an upgrade with no configured Hub must report that no Hub is configured")
	}
	if err := state.SaveConfig(Config{Hubs: []Hub{{URL: "https://first.example"}, {URL: "https://second.example"}}}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	origin, err := upgradeOrigin(state, nil)
	if err != nil || origin != "https://first.example" {
		t.Errorf("default origin = %q, err %v", origin, err)
	}
	origin, err = upgradeOrigin(state, []string{"--origin", "https://other.example/"})
	if err != nil || origin != "https://other.example" {
		t.Errorf("explicit origin = %q, err %v", origin, err)
	}
	if _, err := upgradeOrigin(state, []string{"--origin"}); err == nil {
		t.Error("--origin without a URL is an error")
	}
	if _, err := upgradeOrigin(state, []string{"--origin", "ssh://hub.example"}); err == nil {
		t.Error("--origin must name an http(s) origin")
	}
}

// TestDownloadRefusesOversizedAndFailedFetches pins the fetch limits: a Hub
// that answers 404, or streams more than the limit, cannot fill the state
// directory or the process memory.
func TestDownloadRefusesOversizedAndFailedFetches(t *testing.T) {
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/ok":
			_, _ = io.WriteString(w, "gateway")
		case "/huge":
			_, _ = io.WriteString(w, strings.Repeat("x", 4096))
		case "/broken":
			w.WriteHeader(http.StatusBadGateway)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer hub.Close()
	target := filepath.Join(t.TempDir(), "download")
	if err := download(hub.Client(), hub.URL+"/ok", target, 64); err != nil {
		t.Fatalf("download: %v", err)
	}
	if got := mustRead(t, target); got != "gateway" {
		t.Errorf("downloaded %q", got)
	}
	if err := download(hub.Client(), hub.URL+"/huge", target, 64); err == nil {
		t.Error("an oversized download must be refused")
	}
	if err := download(hub.Client(), hub.URL+"/broken", target, 64); err == nil {
		t.Error("a failed download must be reported")
	}
	if err := download(hub.Client(), hub.URL+"/gone", target, 64); err == nil {
		t.Error("an unreachable download must be reported")
	}
}

// TestSafeArchiveNameRejectsEscapes: nothing in a Hub-published archive may
// write outside the staged tree.
func TestSafeArchiveNameRejectsEscapes(t *testing.T) {
	for _, name := range []string{"", "/absolute", "../escape", "app/../escape", "app//x", "./app/x", `app\x`} {
		if _, err := safeArchiveName(name); err == nil {
			t.Errorf("safeArchiveName(%q) accepted an unsafe path", name)
		}
	}
	for _, name := range []string{"app/pi-reply.js", "connect.sh", "bin/hub-fleet-gateway-darwin-arm64"} {
		if got, err := safeArchiveName(name); err != nil || got != name {
			t.Errorf("safeArchiveName(%q) = %q, %v", name, got, err)
		}
	}
}

// TestInstalledRevisionTracksTheLayout proves the digest `run` publishes on
// every connection follows the installed tree: it is empty while the layout is
// incomplete, and it changes when any published file does.
func TestInstalledRevisionTracksTheLayout(t *testing.T) {
	state := gatewayState(t)
	reported := gatewayRevision(state)
	if revision := reported(); revision != "" {
		t.Fatalf("an incomplete installation must report no revision, got %q", revision)
	}
	installRelease(t, state, "published")
	before := reported()
	if len(before) != 64 {
		t.Fatalf("a complete installation must report a sha256 digest, got %q", before)
	}
	side := filepath.Join(state.AppDirectory, "pi-reply.js")
	if err := os.WriteFile(side, []byte("drifted"), 0o600); err != nil {
		t.Fatal(err)
	}
	if after := reported(); after == before {
		t.Error("the reported revision ignored a change to a published file")
	}
}

// TestRestartHintNamesThePlatformService is the operator-facing half of the
// upgrade: the hint must be the command that activates the swapped-in program.
func TestRestartHintNamesThePlatformService(t *testing.T) {
	hint := restartHint()
	if !strings.Contains(hint, "restart") {
		t.Fatalf("restart hint = %q", hint)
	}
	if _, err := exec.LookPath("systemctl"); err == nil && !strings.Contains(hint, "systemctl") {
		t.Errorf("a systemd host should be told how to restart on systemd: %q", hint)
	}
}

// TestUpgradeFromScratch: a Gateway that has never installed a release still
// lands a complete, digestable layout — the first upgrade of a fresh install.
func TestUpgradeFromScratch(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	if _, err := applyUpgrade(state, hub.URL); err != nil {
		t.Fatalf("applyUpgrade into an empty state directory: %v", err)
	}
	if got := fleetgateway.Revision(state.Home, "installed"); got != release.Manifest["revision"] {
		t.Errorf("installed revision = %q, want %v", got, release.Manifest["revision"])
	}
	for _, member := range fleetgateway.ArchiveMembers() {
		path := filepath.Join(state.Home, member.InstalledDirectory, member.Name)
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s was not installed: %v", member.Tar, err)
			continue
		}
		if installedLayout(t, state)[member.Tar] != string(release.Members[member.Tar]) {
			t.Errorf("%s does not hold the published content", member.Tar)
		}
	}
}

// TestUpgradeKeepsSidecarFilesDiscoverable guards the published inventory the
// tests above depend on: every installed file is a published member, and no
// member lands somewhere the revision digest does not read.
func TestUpgradeKeepsSidecarFilesDiscoverable(t *testing.T) {
	release := newRelease(t, "published")
	hub := release.serve(t)
	state := gatewayState(t)
	if _, err := applyUpgrade(state, hub.URL); err != nil {
		t.Fatalf("applyUpgrade: %v", err)
	}
	published := map[string]bool{}
	for _, member := range fleetgateway.ArchiveMembers() {
		published[member.Name] = true
	}
	for _, dir := range []string{state.AppDirectory, state.BinaryDirectory()} {
		entries, err := os.ReadDir(dir)
		if err != nil {
			t.Fatalf("read %s: %v", dir, err)
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if !published[entry.Name()] {
				t.Errorf("%s is installed but not published", filepath.Join(dir, entry.Name()))
			}
		}
	}
	var sidecars []string
	if err := filepath.WalkDir(state.AppDirectory, func(path string, d fs.DirEntry, err error) error {
		if err == nil && !d.IsDir() && strings.HasPrefix(d.Name(), "pi-") {
			sidecars = append(sidecars, d.Name())
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// The `app/` tree holds exactly the Node program files the release publishes:
	// the Pi worker sidecar set plus the installer's Pi setup program.
	want := append(append([]string{}, fleetgateway.SidecarProgramFiles...), fleetgateway.PiSetupProgramFiles...)
	slices.Sort(sidecars)
	slices.Sort(want)
	if !slices.Equal(sidecars, want) {
		t.Errorf("installed Node program files %v, want %v", sidecars, want)
	}
}
