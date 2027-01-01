// Package enginetailnet owns the userspace transport of one Compat pairing.
// It never dials through the host TCP stack to reach a Tailnet address.
package enginetailnet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/bingliang-zh/Rinca/internal/privatefs"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store"
	"tailscale.com/net/netns"
	"tailscale.com/tsnet"
	"tailscale.com/types/logger"
)

var (
	cgnat       = netip.MustParsePrefix("100.64.0.0/10")
	uuid        = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	ErrIdentity = errors.New("Tailnet pairing identity does not match its private state")
	ErrJoin     = errors.New("could not bring the paired userspace Tailnet online")
)

// Identity is not an authorization credential. The installer pins it from an
// authenticated Hub response before passing it here.
type Identity struct {
	HubID        string `json:"hubId"`
	EnrollmentID string `json:"enrollmentId"`
	BootstrapURL string `json:"bootstrapUrl"`
	HeadscaleURL string `json:"headscaleUrl"`
}

func httpsOrigin(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil &&
		u.Path == "" && u.RawQuery == "" && !u.ForceQuery && u.Fragment == "" && u.String() == origin
}

func (i Identity) Valid() bool {
	return uuid.MatchString(i.HubID) && uuid.MatchString(i.EnrollmentID) &&
		httpsOrigin(i.BootstrapURL) && httpsOrigin(i.HeadscaleURL)
}

var initTransport sync.Once

// Node owns one routing context and node identity. Never share a Node between
// different Headscale instances even if their advertised addresses differ.
type Node struct {
	server   *tsnet.Server
	ip       netip.Addr
	pathMu   sync.Mutex
	lastPath string
}

// Open resumes a persisted node or joins with an explicit managed join key.
// The caller must hold the pairing's exclusive lifecycle lock until Close.
func Open(ctx context.Context, dir string, identity Identity, authKey string) (*Node, error) {
	if err := pin(dir, identity); err != nil {
		return nil, err
	}
	// Do not let tsnet fall back to unrelated ambient credentials or a
	// forced re-login when opening a saved Headscale session.
	for _, name := range []string{"TS_AUTHKEY", "TS_AUTH_KEY", "TS_CLIENT_SECRET", "TS_CLIENT_ID", "TS_ID_TOKEN", "TS_AUDIENCE", "TSNET_FORCE_LOGIN"} {
		if os.Getenv(name) != "" {
			return nil, fmt.Errorf("unsupported ambient Tailscale setting: %s", name)
		}
	}
	initTransport.Do(func() {
		envknob.SetNoLogsNoSupport()
		// The managed device service runs as an ordinary user. In a Linux
		// container a global SO_MARK capability probe can succeed even though
		// this user cannot set the Tailscale bypass mark on its outer sockets.
		// This is process-local and doesn't change inner Listen/Dial routing.
		if runtime.GOOS == "linux" && os.Geteuid() != 0 {
			netns.SetEnabled(false)
		}
	})
	var diagnosis atomic.Pointer[string]
	diagnose := func(format string, args ...any) {
		failure := strings.ToLower(fmt.Sprintf(format, args...))
		var category string
		switch {
		case strings.Contains(failure, "x509") || strings.Contains(failure, "tls handshake"):
			category = "TLS validation"
		case strings.Contains(failure, "no such host") || strings.Contains(failure, "name resolution"):
			category = "DNS resolution"
		case strings.Contains(failure, "permission denied") || strings.Contains(failure, "operation not permitted"):
			category = "network permissions"
		case strings.Contains(failure, "auth key") && (strings.Contains(failure, "invalid") || strings.Contains(failure, "expired") || strings.Contains(failure, "used")):
			category = "admission rejected"
		case strings.Contains(failure, "connection refused") || strings.Contains(failure, "no route to host"):
			category = "control connectivity"
		}
		if category != "" {
			diagnosis.Store(&category)
		}
	}
	srv := &tsnet.Server{
		Dir:        dir,
		Hostname:   "compat-" + identity.EnrollmentID,
		ControlURL: identity.HeadscaleURL,
		AuthKey:    authKey,
		UserLogf:   diagnose,
		Logf:       diagnose,
	}
	status, err := srv.Up(ctx)
	if err != nil {
		state := "unavailable"
		if local, localErr := srv.LocalClient(); localErr == nil {
			check, cancel := context.WithTimeout(context.Background(), time.Second)
			if snapshot, snapshotErr := local.Status(check); snapshotErr == nil {
				switch snapshot.BackendState {
				case "NeedsLogin", "NeedsMachineAuth", "Starting", "Stopped", "Running":
					state = snapshot.BackendState
				}
			}
			cancel()
		}
		_ = srv.Close()
		if reason := diagnosis.Load(); reason != nil {
			return nil, fmt.Errorf("%w (%s; %s)", ErrJoin, state, *reason)
		}
		return nil, fmt.Errorf("%w (%s)", ErrJoin, state)
	}
	local, err := srv.LocalClient()
	if err != nil {
		_ = srv.Close()
		return nil, ErrJoin
	}
	prefs, err := local.GetPrefs(ctx)
	if err != nil || prefs.ControlURL != identity.HeadscaleURL {
		_ = srv.Close()
		return nil, ErrIdentity
	}
	for _, address := range status.TailscaleIPs {
		if cgnat.Contains(address) {
			return &Node{server: srv, ip: address}, nil
		}
	}
	_ = srv.Close()
	return nil, ErrJoin
}

// HasPersistentLogin distinguishes a complete local login from a process
// interrupted during admission. Call only when holding the pairing lock.
// Corrupt or unpinned state is not evidence that it is safe to replace a node.
func HasPersistentLogin(dir string, identity Identity) (bool, error) {
	if _, err := os.Lstat(dir); os.IsNotExist(err) {
		return false, nil
	}
	if err := pin(dir, identity); err != nil {
		return false, err
	}
	path := filepath.Join(dir, "tailscaled.state")
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1024*1024 || !privatefs.PrivatePath(path) {
		return false, ErrIdentity
	}
	body, err := os.ReadFile(path)
	var entries map[ipn.StateKey][]byte
	if err != nil || json.Unmarshal(body, &entries) != nil || entries == nil {
		return false, ErrIdentity
	}
	current := ipn.StateKey(entries[ipn.CurrentProfileStateKey])
	var profiles map[string]ipn.LoginProfile
	if raw := entries[ipn.KnownProfilesStateKey]; len(raw) > 0 && json.Unmarshal(raw, &profiles) != nil {
		return false, ErrIdentity
	}
	if current == "" && len(profiles) == 0 {
		return false, nil
	}
	// Our explicit one-Headscale store can only have one node profile.
	// tsnet writes _profiles, profile prefs, and _current-profile in that
	// order. A stop between those writes is not data corruption.
	if len(profiles) != 1 {
		return false, ErrIdentity
	}
	var profile ipn.LoginProfile
	for _, saved := range profiles {
		profile = saved
	}
	if profile.Key == "" || profile.NodeID == "" || profile.ControlURL != identity.HeadscaleURL ||
		(current != "" && profile.Key != current) {
		return false, ErrIdentity
	}
	if current == "" && len(entries[profile.Key]) == 0 {
		return false, nil
	}
	prefs := ipn.NewPrefs()
	if len(entries[profile.Key]) == 0 || ipn.PrefsFromBytes(entries[profile.Key], prefs) != nil ||
		prefs.ControlURL != identity.HeadscaleURL || prefs.Persist == nil || prefs.Persist.PrivateNodeKey.IsZero() {
		return false, ErrIdentity
	}
	// The persisted node key is the login; a StableNodeID is only stamped
	// by control planes that hand one out (HEADS). Headscale 0.29 stores an
	// empty one, so it must match only when present.
	if prefs.Persist.NodeID != "" && prefs.Persist.NodeID != profile.NodeID {
		return false, ErrIdentity
	}
	if current == "" {
		stateStore, err := store.NewFileStore(logger.Discard, path)
		if err != nil {
			return false, err
		}
		if err := stateStore.WriteState(ipn.CurrentProfileStateKey, []byte(profile.Key)); err != nil {
			return false, err
		}
	}
	return true, nil
}

// ResetPartialLogin may be called with the pairing lock held after the Hub
// returns an unused admission, possibly after retiring an exact orphan. It
// cannot remove a complete login or unrecognized state.
func ResetPartialLogin(dir string, identity Identity) error {
	if saved, err := HasPersistentLogin(dir, identity); err != nil || saved {
		return ErrIdentity
	}
	if err := os.Remove(filepath.Join(dir, "tailscaled.state")); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (n *Node) Address() netip.Addr { return n.ip }

func (n *Node) Ready(ctx context.Context) bool {
	local, err := n.server.LocalClient()
	if err != nil {
		return false
	}
	status, err := local.Status(ctx)
	return err == nil && status.BackendState == "Running" && status.Self != nil && status.Self.Online
}

// Listen exposes the Compat handler only inside this node's Tailnet.
func (n *Node) Listen(port uint16) (net.Listener, error) {
	return n.server.Listen("tcp", netip.AddrPortFrom(n.ip, port).String())
}

// Dial is suitable for a Hub-side connector that receives a verified
// pairing address. It does not resolve names, accept LAN destinations or
// attempt a second network after a failure. It accepts the CGNAT family and
// the ULA family Headscale assigns for IPv6 (fc00::/7), port 8192 only.
func (n *Node) Dial(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
	tailnet := cgnat.Contains(dst.Addr()) || (dst.Addr().Is6() && dst.Addr().IsPrivate())
	if !tailnet || dst.Port() != 8192 {
		return nil, errors.New("invalid Compat Tailnet destination")
	}
	return n.server.Dial(ctx, "tcp", dst.String())
}

// DialDevicePlane connects to the Hub's tailnet device surface at the dial
// address the Hub published at redeem (spec 63 mode binding). The tailnet
// family is enforced; the port rides the published address, because the
// Hub's ingress listener port belongs to the deployment, not to the device.
func (n *Node) DialDevicePlane(ctx context.Context, dst netip.AddrPort, peer *DialPeer) (net.Conn, error) {
	tailnet := cgnat.Contains(dst.Addr()) || (dst.Addr().Is6() && dst.Addr().IsPrivate())
	if !tailnet {
		return nil, errors.New("invalid device-plane Tailnet destination")
	}
	if peer == nil {
		return n.server.Dial(ctx, "tcp", dst.String())
	}
	pin := *peer
	resolve := func(ctx context.Context) (netip.AddrPort, error) {
		return n.resolveHub(ctx, pin, dst.Port())
	}
	resolved, err := resolve(ctx)
	if err != nil {
		return nil, err
	}
	conn, err := n.server.Dial(ctx, "tcp", resolved.String())
	if err != nil {
		return nil, err
	}
	return followIngress(conn, resolved, resolve), nil
}

func (n *Node) Close() error { return n.server.Close() }

func pin(dir string, identity Identity) error {
	if !identity.Valid() {
		return ErrIdentity
	}
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	// Windows reports simulated Unix perm bits (0777/0666 regardless of the
	// real ACL), so privacy is checked through the security descriptor there.
	if !privatefs.PrivatePath(dir) {
		return errors.New("Tailnet node state needs a private directory")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return errors.New("Tailnet node state needs a private directory")
	}
	path := filepath.Join(dir, "compat-identity.json")
	info, err = os.Lstat(path)
	if err == nil {
		if !info.Mode().IsRegular() || info.Size() > 4096 || !privatefs.PrivatePath(path) {
			return ErrIdentity
		}
		body, err := os.ReadFile(path)
		var existing Identity
		if err != nil || json.Unmarshal(body, &existing) != nil || existing != identity {
			return ErrIdentity
		}
		return nil
	}
	if !os.IsNotExist(err) {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 0 {
		return ErrIdentity
	}
	file, err := os.CreateTemp(filepath.Dir(dir), ".compat-tailnet-identity-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	defer file.Close()
	if err := json.NewEncoder(file).Encode(identity); err != nil {
		return err
	}
	if err := file.Sync(); err != nil {
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Link(file.Name(), path); err != nil {
		return err
	}
	return privatefs.SyncDir(dir)
}
