package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"buf.build/go/protovalidate"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
	"github.com/bingliang-zh/Rinca/internal/privatefs"
	"github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/control/v1/controlv1connect"
	"github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1/monitorv1connect"
)

type compatSurfaces struct {
	data, monitor, control http.Handler
	live                   *serviceRuntime
}

func (s compatSurfaces) hardware() hardwareSurfaces {
	return hardwareSurfaces{monitor: s.monitor, control: s.control, live: s.live}
}

// Workers share the handlers (and thus the service runtime), not credentials.
func (s compatSurfaces) bind(data func() []string, monitor, control func() string) http.Handler {
	mux := http.NewServeMux()
	if s.monitor != nil && monitor != nil {
		mux.Handle(monitorv1connect.HardwareMonitorServiceGetSnapshotProcedure, bearerGuard(monitor, s.monitor))
	}
	controlHandler := s.control
	if s.live != nil {
		controlHandler = http.HandlerFunc(s.live.serveControl)
	}
	if controlHandler != nil && control != nil {
		mux.Handle(controlv1connect.HardwareControlServiceGetStatusProcedure, bearerGuard(control, controlHandler))
		mux.Handle(controlv1connect.HardwareControlServiceSetModeProcedure, bearerGuard(control, controlHandler))
	}
	if s.data != nil {
		mux.Handle("GET /ready", dataPlaneGuard(data, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})))
		mux.Handle("/", dataPlaneGuard(data, s.data))
	}
	return mux
}

const (
	pairingManifestName = "pairing.json"
	pairingAddressName  = "tailnet-address"
	pairingJoinedName   = "tailnet-joined"
	pairingRevokedName  = "revoked"
	pairingRetiredName  = "retirement-complete"
)

type pairingManifest struct {
	Identity enginetailnet.Identity `json:"identity"`
}

var credentialPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{32,256}$`)

func privateDir(path string) bool {
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && privatefs.PrivatePath(path)
}

func readPrivate(path string, max int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || !privatefs.PrivatePath(path) || info.Size() > max {
		return nil, errors.New("invalid permissions or size for private pairing file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	value, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || int64(len(value)) > max {
		return nil, errors.New("could not read private pairing file")
	}
	return value, nil
}

func writePrivate(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, ".partial-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	return privatefs.SyncDir(dir)
}

func readPairingManifest(dir string) (pairingManifest, error) {
	var manifest pairingManifest
	if !privateDir(dir) {
		return manifest, errors.New("pairing directory is not private")
	}
	body, err := readPrivate(filepath.Join(dir, pairingManifestName), 4096)
	if err != nil || json.Unmarshal(body, &manifest) != nil || !manifest.Identity.Valid() || filepath.Base(dir) != manifest.Identity.HubID {
		return manifest, errors.New("invalid pairing manifest")
	}
	return manifest, nil
}

func bindPairing(dir string, shared compatSurfaces) (http.Handler, error) {
	readToken := func(name string) (string, error) {
		body, err := readPrivate(filepath.Join(dir, name), 512)
		token := strings.TrimSpace(string(body))
		if err != nil || !credentialPattern.MatchString(token) {
			return "", errors.New("invalid pairing credential")
		}
		return token, nil
	}
	data, err := readToken("data-token")
	if err != nil {
		return nil, err
	}
	// The pairing listener serves the data plane only: monitor, control, and
	// events ride the dialer with the device token (spec 63).
	return shared.bind(func() []string { return []string{data} }, nil, nil), nil
}

func servePairingDirectory(ctx context.Context, root string, shared compatSurfaces, validator protovalidate.Validator) error {
	if !filepath.IsAbs(root) || !privateDir(root) {
		return errors.New("managed pairing root must be a private absolute directory")
	}
	registry := enginetailnet.NewRegistry()
	type worker struct {
		cancel   func()
		manifest pairingManifest
	}
	workers := make(map[string]worker)
	type finished struct {
		id  string
		err error
	}
	completed := make(chan finished)
	retryAt := make(map[string]time.Time)
	start := func() error {
		entries, err := os.ReadDir(root)
		if err != nil {
			return err
		}
		present := make(map[string]bool)
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			dir := filepath.Join(root, entry.Name())
			if pairingPaused(dir) {
				continue
			}
			manifest, err := readPairingManifest(dir)
			if err != nil {
				continue
			}
			id := manifest.Identity.HubID
			if _, err := readPrivate(filepath.Join(dir, pairingRevokedName), 32); err == nil {
				if _, active := workers[id]; !active {
					if unlock, err := tryPairingLock(dir); err == nil {
						if _, err := readPrivate(filepath.Join(dir, pairingRevokedName), 32); err == nil {
							_ = retirePairingFiles(dir)
						}
						unlock()
					}
				}
				continue
			} else if !os.IsNotExist(err) {
				continue
			}
			present[id] = true
			if existing, active := workers[id]; active {
				if existing.manifest != manifest {
					existing.cancel()
				}
				continue
			}
			if time.Now().Before(retryAt[id]) {
				continue
			}
			workerCtx, cancel := context.WithCancel(ctx)
			workers[id] = worker{cancel, manifest}
			go func() {
				err := servePairing(workerCtx, dir, manifest, shared, registry, validator)
				select {
				case completed <- finished{id, err}:
				case <-ctx.Done():
				}
			}()
		}
		for id, active := range workers {
			if !present[id] {
				active.cancel()
			}
		}
		for id := range retryAt {
			if !present[id] {
				delete(retryAt, id)
			}
		}
		return nil
	}
	defer func() {
		for _, active := range workers {
			active.cancel()
		}
	}()
	if err := start(); err != nil {
		return err
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
			if err := start(); err != nil {
				return err
			}
		case result := <-completed:
			delete(workers, result.id)
			retryAt[result.id] = time.Now().Add(3 * time.Second)
			if result.err != nil && !errors.Is(result.err, context.Canceled) {
				if errors.Is(result.err, enginetailnet.ErrJoin) || errors.Is(result.err, enginetailnet.ErrIdentity) {
					log.Printf("managed engine pairing %s: %v; retry scheduled", result.id, result.err)
				} else {
					log.Printf("managed engine pairing %s unavailable; retry scheduled", result.id)
				}
			}
		}
	}
}

func tryPairingLock(dir string) (func(), error) {
	file, err := lockNode(filepath.Join(dir, "node.lock"))
	if err != nil {
		return nil, err
	}
	opened, openedErr := file.Stat()
	current, currentErr := os.Lstat(filepath.Join(dir, "node.lock"))
	if openedErr != nil || currentErr != nil || !os.SameFile(opened, current) {
		file.Close()
		return nil, errors.New("managed pairing was replaced while taking the lock")
	}
	return func() { _ = file.Close() }, nil
}

func servePairing(ctx context.Context, dir string, manifest pairingManifest, shared compatSurfaces, registry *enginetailnet.Registry, validator protovalidate.Validator) error {
	unlock, err := tryPairingLock(dir)
	if err != nil {
		return err
	}
	defer unlock()
	if current, err := readPairingManifest(dir); err != nil || current != manifest || pairingPaused(dir) {
		return context.Canceled
	}
	handler, err := bindPairing(dir, shared)
	if err != nil {
		return err
	}
	keyPath := filepath.Join(dir, "join-key")
	key, err := readPrivate(keyPath, 512)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	nodeDir := filepath.Join(dir, "tailscale")
	saved, err := enginetailnet.HasPersistentLogin(nodeDir, manifest.Identity)
	if err != nil {
		return err
	}
	if !saved && len(key) == 0 {
		return errors.New("managed node has no saved admission")
	}
	if _, err := readPrivate(filepath.Join(dir, pairingJoinedName), 64); !os.IsNotExist(err) && (err != nil || !saved) {
		return errors.New("managed node identity is missing or damaged")
	}
	if saved {
		key = nil
	}
	addrPath := filepath.Join(dir, pairingAddressName)
	if err := os.Remove(addrPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	retired := false
	defer func() {
		if !retired {
			_ = os.Remove(addrPath)
		}
	}()
	nodeCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	target := enrollTarget{HubURL: manifest.Identity.BootstrapURL, StateFile: filepath.Join(dir, "enrollment.json")}
	// Retire only on an authoritative invalidation of the accepted device
	// credential: either the dial itself is refused a 401 by the pinned Hub,
	// or the registration watch sees one on an authenticated probe (spec 63).
	revoked := make(chan struct{}, 1)
	markRevoked := func() bool {
		if err := writePrivate(filepath.Join(dir, pairingRevokedName), []byte("retired\n")); err != nil {
			return false
		}
		select {
		case revoked <- struct{}{}:
		default:
		}
		cancel()
		return true
	}
	// The managed pairing dials its Hub for monitor/control/events (spec 63).
	// The inbound listener inside this pairing serves the data plane only.
	route := func(ctx context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" {
			return nil, errors.New("managed pairings route TCP only")
		}
		dst, err := netip.ParseAddrPort(address)
		if err != nil {
			return nil, err
		}
		state, err := loadEnrollState(target.StateFile)
		if err != nil || state.DialURL == "" {
			return nil, errors.New("missing managed dial state")
		}
		if state.DialPeer != nil && state.DialPeer.Name != "compat-"+manifest.Identity.HubID {
			return nil, enginetailnet.ErrIdentity
		}
		return registry.Dial(ctx, manifest.Identity.HubID, dst, state.DialPeer)
	}
	target.route = route
	// Keep the node lock until no old worker can write to a reused slot.
	var workers sync.WaitGroup
	workers.Go(func() {
		err := dialHub(nodeCtx, manifest.Identity.BootstrapURL, target.StateFile,
			shared.hardware(), validator, route)
		if errors.Is(err, errCredentialRetired) && nodeCtx.Err() == nil {
			markRevoked()
			return
		}
		if err != nil && !errors.Is(err, context.Canceled) && nodeCtx.Err() == nil {
			log.Printf("managed pairing %s: hub dial stopped: %v", manifest.Identity.HubID, err)
		}
	})
	workers.Go(func() { watchPairingRegistration(nodeCtx, target, markRevoked) })
	err = registry.Serve(nodeCtx, nodeDir, manifest.Identity, strings.TrimSpace(string(key)), handler, func(address netip.Addr) error {
		if err := writePrivate(filepath.Join(dir, pairingJoinedName), []byte(address.String()+"\n")); err != nil {
			return err
		}
		if err := writePrivate(addrPath, []byte(address.String()+"\n")); err != nil {
			return err
		}
		if err := os.Remove(keyPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	})
	cancel()
	workers.Wait()
	select {
	case <-revoked:
		retired = true
		if cleanupErr := retirePairingFiles(dir); cleanupErr != nil {
			return cleanupErr
		}
	default:
	}
	return err
}

func retirePairingFiles(dir string) error {
	if _, err := readPrivate(filepath.Join(dir, pairingRetiredName), 32); err == nil {
		return nil
	}
	for _, name := range []string{pairingAddressName, pairingJoinedName, "data-token", "continuation-token", "join-key", "enrollment.json", "enrollment.json.pending", "tailscale"} {
		if err := os.RemoveAll(filepath.Join(dir, name)); err != nil {
			return err
		}
	}
	return writePrivate(filepath.Join(dir, pairingRetiredName), []byte("removed\n"))
}

func watchPairingRegistration(ctx context.Context, target enrollTarget, revoked func() bool) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	if transport := target.route.transport(); transport != nil {
		client.Transport = transport
	}
	for {
		if ctx.Err() != nil {
			return
		}
		state, err := loadEnrollState(target.StateFile)
		if err == nil && state.DeviceToken != "" {
			if target.route != nil {
				retirePrevious(ctx, client, filepath.Dir(target.StateFile), state)
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodGet,
				state.effectiveHubURL(target.HubURL)+"/engine/status", nil)
			if err == nil {
				req.Header.Set("Authorization", "Bearer "+state.DeviceToken)
				response, err := client.Do(req)
				if err == nil {
					response.Body.Close()
					if response.StatusCode == http.StatusUnauthorized && revoked() {
						return
					}
				}
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
