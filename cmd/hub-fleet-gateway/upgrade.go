// `hub-fleet-gateway upgrade` — fetch and apply the Gateway release the Hub
// publishes (spec 63: the Gateway is one Go program plus the unchanged Pi worker
// sidecar files, and one Hub-published layout describes both).
//
// The Hub publishes one manifest and one gzip tar archive targeted to this
// executable's platform. The manifest lists every release member with its size
// and SHA-256 digest; the archive carries common assets plus the current binary.
//
// It also publishes the archive digest and global layout revision. Upgrade:
//
//  1. fetches the manifest and the archive into <home>/pending;
//  2. verifies the archive digest, each included member digest, and the global
//     revision metadata, rejecting members the installed inventory does not know;
//  3. expands the verified members into <home>/staged;
//  4. swaps them in: the sidecar program tree is replaced as a unit while the
//     installed `app/node_modules` (Pi's own dependencies, installed by npm and
//     not shipped) moves with it, and the Gateway program for this platform is
//     replaced by rename-into-place, since a running executable cannot be
//     truncated on Windows;
//  5. keeps the release it replaced in <home>/previous so a failed swap can be
//     rolled back, and drops it only after the new program verified itself.
//
// Nothing here consults npm, the host Tailscale client, or the old Node
// launcher: the release layout is the one in internal/fleetgateway/release.go.

package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/bingliang-zh/Rinca/internal/fleetgateway"
)

const trayName = "hub-fleet-gateway-tray.exe"

const (
	upgradeFetchTimeout = 5 * time.Minute
	maxArchiveBytes     = 128 * 1024 * 1024
	maxMemberBytes      = 96 * 1024 * 1024
)

// publishedManifest is the Hub's release description.
type publishedManifest struct {
	Version   int    `json:"version"`
	Algorithm string `json:"algorithm"`
	Revision  any    `json:"revision"`
	Archive   struct {
		Name     string   `json:"name"`
		Download string   `json:"download"`
		Size     int64    `json:"size"`
		SHA256   string   `json:"sha256"`
		Members  []string `json:"members"`
	} `json:"archive"`
	Members []struct {
		Name   string `json:"name"`
		Size   int64  `json:"size"`
		SHA256 string `json:"sha256"`
	} `json:"members"`
}

// upgradeCLI is the `hub-fleet-gateway upgrade` subcommand.
func upgradeCLI(state *State, args []string) error {
	origin, err := upgradeOrigin(state, args)
	if err != nil {
		return err
	}
	service := managedUpgradeService(state)
	revision, err := applyUpgradeWithService(state, origin, service)
	if err != nil {
		return err
	}
	if revision == "" {
		fmt.Println("Gateway updated; the Hub published no comparable revision.")
	} else {
		fmt.Printf("Gateway updated to revision %s.\n", revision)
	}
	if service.start == nil {
		fmt.Println(restartHint())
	}
	return nil
}

// upgradeOrigin resolves which Hub to fetch from: --origin when given,
// otherwise the configured Hubs in order.
func upgradeOrigin(state *State, args []string) (string, error) {
	explicit := ""
	for index, argument := range args {
		if argument == "--origin" || argument == "--hub" {
			if index+1 >= len(args) {
				return "", errors.New("--origin requires a Hub URL")
			}
			explicit = args[index+1]
		}
	}
	if explicit != "" {
		if !hubURLPattern.MatchString(strings.TrimRight(explicit, "/")) {
			return "", fmt.Errorf("invalid Hub URL %q", explicit)
		}
		return strings.TrimRight(explicit, "/"), nil
	}
	config, err := state.LoadConfig()
	if err != nil {
		return "", err
	}
	if len(config.Hubs) == 0 {
		return "", errNoHubConfigured
	}
	return strings.TrimRight(config.Hubs[0].URL, "/"), nil
}

// applyUpgrade fetches, verifies, expands and swaps one release, and reports the
// revision the Hub published ("" when it published none).
func applyUpgrade(state *State, origin string) (string, error) {
	return applyUpgradeWithService(state, origin, upgradeService{})
}

type upgradeService struct {
	stop, start func() error
	waitForHub  bool
}

func applyUpgradeWithService(state *State, origin string, service upgradeService) (string, error) {
	lock := filepath.Join(state.Home, "upgrade.lock")
	if err := os.Mkdir(lock, 0o700); err != nil {
		return "", fmt.Errorf("cannot acquire Gateway upgrade lock: %w", err)
	}
	keepStaged := false
	defer func() {
		if !keepStaged {
			_ = os.Remove(lock)
		}
	}()
	client := &http.Client{Timeout: upgradeFetchTimeout, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	manifestURL := fleetgateway.ManifestPath(origin) + "?platform=" + runtime.GOOS + "-" + runtime.GOARCH
	pending := filepath.Join(state.Home, "pending")
	if err := os.RemoveAll(pending); err != nil {
		return "", err
	}
	if err := os.MkdirAll(pending, 0o700); err != nil {
		return "", err
	}
	defer os.RemoveAll(pending)
	if err := download(client, manifestURL, filepath.Join(pending, "manifest.json"), 1024*1024); err != nil {
		return "", err
	}
	manifest, err := loadManifest(filepath.Join(pending, "manifest.json"))
	if err != nil {
		return "", err
	}
	archivePath := filepath.Join(pending, filepath.Base(manifest.Archive.Name))
	if err := download(client, origin+manifest.Archive.Download, archivePath, maxArchiveBytes); err != nil {
		return "", err
	}
	members, err := extractVerified(archivePath, manifest)
	if err != nil {
		return "", err
	}
	staged := filepath.Join(state.Home, "staged")
	if err := os.RemoveAll(staged); err != nil {
		return "", err
	}
	if err := os.MkdirAll(staged, 0o700); err != nil {
		return "", err
	}
	defer func() {
		if !keepStaged {
			_ = os.RemoveAll(staged)
		}
	}()
	for _, member := range fleetgateway.ArchiveMembers() {
		contents, ok := members[member.Tar]
		if !ok {
			// A platform-targeted release carries common assets plus this
			// executable only; preserve the other architecture binaries already
			// installed so the global layout remains available for rollback.
			contents, err = os.ReadFile(filepath.Join(state.Home, member.InstalledDirectory, member.Name))
			if errors.Is(err, os.ErrNotExist) && member.Kind == "binary" && member.Name != installedBinaryName() {
				continue // This installation intentionally carries only its own platform binary.
			}
			if err != nil {
				return "", fmt.Errorf("the installed Gateway layout is missing %s", member.Tar)
			}
		}
		// The staged tree mirrors the installation layout: sidecar files under
		// `app/`, Gateway programs under `bin/`, installer copies at the root,
		// so the swap can move the sidecar tree as a unit.
		stagedPath := filepath.Join(staged, member.InstalledDirectory, member.Name)
		if err := writePrivateFile(stagedPath, contents, fleetgateway.FileMode(member.Name)); err != nil {
			return "", err
		}
	}
	published, _ := manifest.revision()
	var undo upgradeUndo
	rollback := func(failure error, activationAttempted bool) (string, error) {
		if activationAttempted && service.stop != nil {
			if err := service.stop(); err != nil {
				failure = errors.Join(failure, fmt.Errorf("could not stop the failed Gateway before restoring it: %w", err))
			}
		}
		if err := undo.rollback(); err != nil {
			keepStaged = true
			return "", errors.Join(failure, fmt.Errorf("Gateway rollback failed; recovery files were kept: %w", err))
		}
		if service.start != nil && (service.stop != nil || activationAttempted) {
			if err := service.start(); err != nil {
				return "", errors.Join(failure, fmt.Errorf("could not restart the restored Gateway: %w", err))
			}
		}
		return "", failure
	}
	if service.stop != nil {
		if err := service.stop(); err != nil {
			return rollback(fmt.Errorf("could not stop the installed Gateway: %w", err), false)
		}
	}
	if err := swapIn(state, staged, &undo); err != nil {
		return rollback(err, false)
	}
	if runtime.GOOS == "windows" {
		tray := filepath.Join(state.BinaryDirectory(), trayName)
		// Older installations keep their original task until Connect migrates it.
		if _, err := os.Stat(tray); err == nil {
			if err := undo.rename(tray, filepath.Join(state.Home, "previous", "bin", trayName)); err != nil {
				return rollback(err, false)
			}
			cli := filepath.Join(state.BinaryDirectory(), installedBinaryName())
			if out, err := exec.Command(cli, "install-tray").CombinedOutput(); err != nil {
				return rollback(fmt.Errorf("update Gateway tray: %w: %s", err, out), false)
			}
			undo = append(undo, func() error { return os.Remove(tray) })
		} else if !errors.Is(err, os.ErrNotExist) {
			return rollback(err, false)
		}
	}
	if published != "" && len(manifest.Archive.Members) != 0 {
		marker := filepath.Join(state.Home, "release-revision")
		previous, readErr := os.ReadFile(marker)
		if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
			return rollback(readErr, false)
		}
		if err := writePrivateFile(marker, []byte(published+"\n"), 0o600); err != nil {
			return rollback(err, false)
		}
		undo = append(undo, func() error {
			if errors.Is(readErr, os.ErrNotExist) {
				return os.Remove(marker)
			}
			return writePrivateFile(marker, previous, 0o600)
		})
	}
	if published != "" && fleetgateway.Revision(state.Home, "installed") != published {
		return rollback(errors.New("the installed Gateway layout does not match the published revision"), false)
	}
	if service.start != nil {
		if err := activateUpgrade(lock, origin, service); err != nil {
			return rollback(fmt.Errorf("could not activate the new Gateway: %w", err), true)
		}
		_ = os.RemoveAll(filepath.Join(state.Home, "previous"))
	}
	return published, nil
}

// loadManifest parses and validates the published release description against
// the layout this binary installs.
func loadManifest(path string) (*publishedManifest, error) {
	contents, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var manifest publishedManifest
	if json.Unmarshal(contents, &manifest) != nil {
		return nil, errors.New("the Hub published an unreadable Gateway manifest")
	}
	if manifest.Version != fleetgateway.ManifestVersion {
		return nil, fmt.Errorf("unsupported Gateway manifest version %d", manifest.Version)
	}
	if manifest.Algorithm != fleetgateway.RevisionAlgorithm {
		return nil, fmt.Errorf("unsupported Gateway revision algorithm %q", manifest.Algorithm)
	}
	if filepath.Base(manifest.Archive.Name) != manifest.Archive.Name || manifest.Archive.Name == "" ||
		manifest.Archive.Size <= 0 || !hexDigest(manifest.Archive.SHA256) ||
		!strings.HasPrefix(manifest.Archive.Download, "/") {
		return nil, errors.New("the Hub published no usable Gateway archive")
	}
	known := map[string]bool{}
	for _, member := range fleetgateway.ArchiveMembers() {
		known[member.Tar] = true
	}
	listed := map[string]bool{}
	for _, entry := range manifest.Members {
		if !known[entry.Name] {
			// The Hub ships a member this Gateway cannot install: the two are
			// different releases and neither may half-install the other.
			return nil, errors.New("the Hub published a Gateway layout this version cannot install")
		}
		if listed[entry.Name] || entry.Size < 0 || !hexDigest(entry.SHA256) {
			return nil, errors.New("invalid Gateway manifest member entry")
		}
		listed[entry.Name] = true
	}
	for member := range known {
		if !listed[member] {
			return nil, errors.New("the Hub published an incomplete Gateway layout")
		}
	}
	if _, ok := manifest.revision(); !ok {
		return nil, errors.New("the Gateway manifest revision is invalid")
	}
	if len(manifest.Archive.Members) != 0 {
		included := map[string]bool{}
		for _, name := range manifest.Archive.Members {
			if !listed[name] || included[name] {
				return nil, errors.New("invalid Gateway archive member list")
			}
			included[name] = true
		}
		for _, member := range fleetgateway.ArchiveMembers() {
			want := member.Kind != "binary" || member.Name == fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH)
			if included[member.Tar] != want {
				return nil, errors.New("Gateway archive does not match this platform")
			}
		}
	}
	return &manifest, nil
}

func (m *publishedManifest) revision() (string, bool) {
	value, ok := m.Revision.(string)
	if !ok || !hexDigest(value) || len(m.Members) == 0 {
		return "", false
	}
	digest := sha256.New()
	for _, member := range m.Members {
		body, err := hex.DecodeString(member.SHA256)
		if err != nil {
			return "", false
		}
		digest.Write([]byte(member.Name))
		digest.Write([]byte(":"))
		digest.Write(body)
	}
	return value, hex.EncodeToString(digest.Sum(nil)) == value
}

func hexDigest(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// extractVerified reads the archive and checks every member digest, so a
// truncated or substituted download never reaches the installation.
func extractVerified(archivePath string, manifest *publishedManifest) (map[string][]byte, error) {
	raw, err := os.ReadFile(archivePath)
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) != manifest.Archive.Size {
		return nil, errors.New("the downloaded Gateway archive size does not match the manifest")
	}
	if digest := sha256.Sum256(raw); hex.EncodeToString(digest[:]) != manifest.Archive.SHA256 {
		return nil, errors.New("the downloaded Gateway archive checksum does not match the manifest")
	}
	reader, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, errors.New("the Gateway archive is not valid gzip data")
	}
	defer reader.Close()
	expected := map[string]struct {
		size   int64
		digest string
	}{}
	included := map[string]bool{}
	for _, name := range manifest.Archive.Members {
		included[name] = true
	}
	for _, entry := range manifest.Members {
		if len(included) != 0 && !included[entry.Name] {
			continue
		}
		expected[entry.Name] = struct {
			size   int64
			digest string
		}{entry.Size, entry.SHA256}
	}
	contents := map[string][]byte{}
	archive := tar.NewReader(reader)
	for {
		header, err := archive.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, errors.New("the Gateway archive is malformed")
		}
		if header.Typeflag != tar.TypeReg {
			continue
		}
		name, err := safeArchiveName(header.Name)
		if err != nil {
			return nil, err
		}
		entry, ok := expected[name]
		if !ok {
			return nil, fmt.Errorf("the Gateway archive carries an unexpected member: %s", name)
		}
		if header.Size > maxMemberBytes {
			return nil, fmt.Errorf("the Gateway archive member is too large: %s", name)
		}
		body, err := io.ReadAll(io.LimitReader(archive, entry.size+1))
		if err != nil || int64(len(body)) != entry.size {
			return nil, fmt.Errorf("the Gateway archive member is truncated: %s", name)
		}
		if digest := sha256.Sum256(body); hex.EncodeToString(digest[:]) != entry.digest {
			return nil, fmt.Errorf("the Gateway archive member does not match the manifest: %s", name)
		}
		contents[name] = body
	}
	if len(contents) != len(expected) {
		return nil, errors.New("the Gateway archive is missing published members")
	}
	return contents, nil
}

// safeArchiveName rejects any member that could escape the staged tree.
func safeArchiveName(name string) (string, error) {
	cleaned := filepath.ToSlash(name)
	if cleaned == "" || filepath.IsAbs(cleaned) || strings.HasPrefix(cleaned, "/") ||
		strings.Contains(cleaned, `\`) {
		return "", fmt.Errorf("unsafe archive path: %q", name)
	}
	for _, part := range strings.Split(cleaned, "/") {
		if part == "" || part == "." || part == ".." {
			return "", fmt.Errorf("unsafe archive path: %q", name)
		}
	}
	return cleaned, nil
}

// swapIn installs the staged layout: the sidecar program tree as a unit
// (retaining the installed node_modules) and the published Gateway programs and
// installer copies by rename-into-place, since a running executable cannot be
// truncated on Windows. The release it replaced survives in <home>/previous
// until the new program has verified itself.
type upgradeUndo []func() error

func (u *upgradeUndo) rename(from, to string) error {
	if err := os.Rename(from, to); err != nil {
		return err
	}
	*u = append(*u, func() error { return os.Rename(to, from) })
	return nil
}

func (u upgradeUndo) rollback() error {
	for i := len(u) - 1; i >= 0; i-- {
		if err := u[i](); err != nil {
			return err
		}
	}
	return nil
}

func swapIn(state *State, staged string, undo *upgradeUndo) error {
	previous := filepath.Join(state.Home, "previous")
	if err := os.RemoveAll(previous); err != nil {
		return err
	}
	app := state.AppDirectory
	if _, err := os.Stat(filepath.Join(app, "pi-native-worker.mjs")); err == nil {
		if err := os.MkdirAll(previous, 0o700); err != nil {
			return err
		}
		if err := undo.rename(app, filepath.Join(previous, filepath.Base(app))); err != nil {
			return err
		}
	}
	if installed := filepath.Join(previous, filepath.Base(app), "node_modules"); directoryExists(installed) {
		if err := undo.rename(installed, filepath.Join(staged, "app", "node_modules")); err != nil {
			return err
		}
	}
	if err := os.MkdirAll(filepath.Dir(app), 0o700); err != nil {
		return err
	}
	// rename(2) replaces a file but refuses to move a directory onto a
	// directory on macOS and Windows, so an empty `app/` placeholder — from a
	// first install or an interrupted upgrade — must not stand in the way.
	if err := removeEmptyDirectory(app); err != nil {
		return err
	}
	if err := undo.rename(filepath.Join(staged, "app"), app); err != nil {
		return err
	}
	return installPrograms(state, staged, undo)
}

// installPrograms places every member the release keeps outside `app/` — one
// Gateway program per supported platform and the installer copies — under the
// names the Hub published, keeping the copies they displace for rollback. The
// names are not cosmetic: the revision digest reads exactly the member names
// the Hub published, so an installation that ships less than the release
// publishes can never claim the revision the Hub published.
func installPrograms(state *State, staged string, undo *upgradeUndo) error {
	for _, member := range fleetgateway.ArchiveMembers() {
		if member.Kind == "sidecar" || member.Kind == "tool" {
			// Both ship inside `app/`, which swapIn replaces as a unit, so they are
			// already in place here.
			continue
		}
		directory := filepath.Join(state.Home, member.InstalledDirectory)
		if member.Kind == "binary" {
			// This platform's program is the one the service is about to run, and
			// a running executable cannot be truncated on Windows: it is placed by
			// rename into the directory the service launches from.
			directory = state.BinaryDirectory()
		}
		contents, err := os.ReadFile(filepath.Join(staged, member.InstalledDirectory, member.Name))
		if err != nil {
			if member.Kind == "binary" && member.Name != installedBinaryName() && errors.Is(err, os.ErrNotExist) {
				continue // Other platform executables are not part of this installation.
			}
			if member.Name == installedBinaryName() {
				return fmt.Errorf("the release publishes no %s Gateway program", runtime.GOOS+"/"+runtime.GOARCH)
			}
			return err
		}
		if err := os.MkdirAll(directory, 0o700); err != nil {
			return err
		}
		target := filepath.Join(directory, member.Name)
		retained := ""
		if info, err := os.Stat(target); err == nil {
			if !info.Mode().IsRegular() {
				return fmt.Errorf("cannot replace Gateway program %s: not a regular file", target)
			}
			retained = filepath.Join(state.Home, "previous", "programs", member.InstalledDirectory, member.Name)
			if member.Kind == "binary" {
				retained = filepath.Join(state.Home, "previous", "bin", member.Name)
			}
			if err := os.MkdirAll(filepath.Dir(retained), 0o700); err != nil {
				return err
			}
			if err := undo.rename(target, retained); err != nil {
				return err
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		mode := fleetgateway.FileMode(member.Name)
		if err := writePrivateFile(target, contents, mode); err != nil {
			return err
		}
		*undo = append(*undo, func() error { return os.Remove(target) })
	}
	return nil
}

// installedBinaryName is this platform's installed Gateway program name.
func installedBinaryName() string {
	return fleetgateway.BinaryReleaseName(runtime.GOOS, runtime.GOARCH)
}

// download fetches one URL into target, refusing an oversized body.
func download(client *http.Client, url, target string, limit int64) error {
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return errors.New("the Hub download is unreachable")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("the Hub download returned HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, limit+1))
	if err != nil {
		return errors.New("the Hub download was interrupted")
	}
	if int64(len(body)) > limit {
		return errors.New("the Hub download exceeded its size limit")
	}
	return writePrivateFile(target, body, 0o600)
}

func writePrivateFile(path string, contents []byte, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	name := temporary.Name()
	defer os.Remove(name)
	if _, err := temporary.Write(contents); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Chmod(mode); err != nil {
		temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func directoryExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// removeEmptyDirectory retires a directory the sidecar swap has to take the
// place of. A directory that holds anything is a sidecar tree and stays put:
// only an empty placeholder is dropped.
func removeEmptyDirectory(path string) error {
	entries, err := os.ReadDir(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if len(entries) != 0 {
		return nil
	}
	return os.Remove(path)
}

// installedRevision reports the digest of the layout currently installed, for
// the `gateway.revision` event every device connection publishes.
func gatewayRevision(state *State) func() string {
	return func() string { return fleetgateway.Revision(state.Home, "installed") }
}

// restartHint is the operator-facing next step after a swapped-in release.
func restartHint() string {
	if _, err := exec.LookPath("systemctl"); err == nil {
		return "restart the Gateway service (systemctl --user restart hub-fleet-gateway.service)"
	}
	return "restart the Gateway service"
}
