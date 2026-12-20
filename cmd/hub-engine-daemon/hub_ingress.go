// The Hub device-surface ingress (spec 63 mode binding): an auth-on Hub
// serves its device surface at its tailnet dial address. This process embeds
// the Hub's own tsnet node (tagged tag:hub), listens on that node's address
// with TLS, and splices every session to the Hub's dedicated device-surface
// listener over loopback. The arrival network is decided structurally, not
// by a header: the only path to the device surface is this tailnet listener
// — the Hub's public listener keeps refusing plain-network arrivals with 403
// tailnet_required, and nothing in the splice lets a public request choose
// the device listener.
//
// The node identity, state directory, and lifecycle are the same
// enginetailnet contract every device pairing uses: one node per Hub, under
// that pairing's private state directory, joined with a tagged PreAuthKey,
// never touching a host Tailscale client.

package main

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/bingliangWithBots/ai-proxy-hub/internal/enginetailnet"
)

type ingressConfig struct {
	stateDir    string
	instanceID  string // the Hub's stable UUID: also the node's pinned identity
	controlURL  string // https Headscale origin
	authKeyFile string
	listen      string // tailnet port to serve, e.g. 443
	upstream    string // the Hub's device-surface listener, host:port
	certFile    string
	keyFile     string
	linkBind    string // optional loopback engine-link listener, host:port
	linkFault   string // when this file exists the link refuses (lab hook)
}

var ingressUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func ingressConfigFromEnv() (ingressConfig, error) {
	config := ingressConfig{
		stateDir:    os.Getenv("HUB_INGRESS_STATE_DIR"),
		instanceID:  strings.TrimSpace(readFirstLine(os.Getenv("HUB_ENGINE_INSTANCE_ID_FILE"))),
		controlURL:  os.Getenv("HUB_HEADSCALE_LOGIN_URL"),
		authKeyFile: os.Getenv("HUB_INGRESS_JOIN_KEY_FILE"),
		listen:      env("HUB_INGRESS_TAILNET_PORT", "443"),
		upstream:    os.Getenv("HUB_INGRESS_UPSTREAM"),
		certFile:    os.Getenv("HUB_INGRESS_CERT_FILE"),
		keyFile:     os.Getenv("HUB_INGRESS_KEY_FILE"),
		linkBind:    os.Getenv("HUB_ENGINE_LINK_BIND"),
		linkFault:   os.Getenv("HUB_ENGINE_LINK_FAULT_FILE"),
	}
	if !filepath.IsAbs(config.stateDir) || config.controlURL == "" || config.upstream == "" ||
		config.certFile == "" || config.keyFile == "" || !ingressUUID.MatchString(config.instanceID) {
		return config, errors.New("hub-ingress requires a private state dir, the Hub instance id, an https Headscale origin, an upstream address, and a TLS keypair")
	}
	if _, err := net.LookupPort("tcp", config.listen); err != nil {
		return config, fmt.Errorf("invalid ingress tailnet port: %w", err)
	}
	return config, nil
}

// hubIngressIdentity maps the Hub deployment onto the pairing identity
// contract: the Hub instance UUID stands for both ids, and the control
// plane's own origin is also the bootstrap origin. The pin file inside the
// state dir fences the node to this deployment forever.
func hubIngressIdentity(config ingressConfig) enginetailnet.Identity {
	return enginetailnet.Identity{
		HubID: config.instanceID, EnrollmentID: config.instanceID,
		BootstrapURL: config.controlURL, HeadscaleURL: config.controlURL,
	}
}

// runHubIngress keeps the Hub's tailnet device-surface listener alive. It
// exits nonzero on setup failure so the supervisor restarts it; steady-state
// join loss is retried internally with backoff.
func runHubIngress() {
	config, err := ingressConfigFromEnv()
	if err != nil {
		log.Fatalf("hub-ingress: %v", err)
	}
	certificate, err := tls.LoadX509KeyPair(config.certFile, config.keyFile)
	if err != nil {
		log.Fatalf("hub-ingress: TLS keypair: %v", err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	for attempt := 0; ; attempt++ {
		err := serveHubIngress(ctx, config, certificate)
		if ctx.Err() != nil {
			return
		}
		if err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, net.ErrClosed) {
			log.Printf("hub-ingress: %v (retry scheduled)", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(1+attempt%15) * time.Second):
		}
	}
}

// ingressNode is the seam unit tests pin: production joins through the
// shared enginetailnet contract; tests substitute a fake listener node.
type ingressNode interface {
	Address() netip.Addr
	Listen(port uint16) (net.Listener, error)
	DialCompat(context.Context, netip.AddrPort) (net.Conn, error)
	Close() error
}

var openHubIngressNode = func(ctx context.Context, config ingressConfig, authKey string) (ingressNode, error) {
	return hubIngressNode(ctx, config, authKey)
}

type hubIngressHandle struct{ node *enginetailnet.Node }

func (h hubIngressHandle) Address() netip.Addr { return h.node.Address() }
func (h hubIngressHandle) Listen(port uint16) (net.Listener, error) {
	return h.node.Listen(port)
}

// DialCompat is the Hub→engine data-plane bridge path: CGNAT family, port
// 8192 only, exactly like the standalone link's pinned destinations.
func (h hubIngressHandle) DialCompat(ctx context.Context, dst netip.AddrPort) (net.Conn, error) {
	return h.node.Dial(ctx, dst)
}
func (h hubIngressHandle) Close() error { return h.node.Close() }

func hubIngressNode(ctx context.Context, config ingressConfig, authKey string) (ingressNode, error) {
	node, err := enginetailnet.Open(ctx, config.stateDir, hubIngressIdentity(config), authKey)
	if err != nil {
		return nil, err
	}
	return hubIngressHandle{node}, nil
}

func serveHubIngress(ctx context.Context, config ingressConfig, certificate tls.Certificate) error {
	if err := os.Mkdir(config.stateDir, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	var authKey string
	if config.authKeyFile != "" {
		if contents, err := os.ReadFile(config.authKeyFile); err == nil {
			authKey = strings.TrimSpace(string(contents))
		} else if !os.IsNotExist(err) {
			return err
		}
	}
	nodeCtx, cancelNode := context.WithTimeout(ctx, 60*time.Second)
	node, err := openHubIngressNode(nodeCtx, config, authKey)
	cancelNode()
	if err != nil {
		return fmt.Errorf("join %s: %w", config.controlURL, err)
	}
	defer node.Close()
	port, err := net.LookupPort("tcp", config.listen)
	if err != nil {
		return err
	}
	listener, err := node.Listen(uint16(port))
	if err != nil {
		return err
	}
	defer listener.Close()
	if authKey != "" && config.authKeyFile != "" {
		// The admission is spent; a later restart rejoins with the
		// persisted node identity alone.
		_ = os.Remove(config.authKeyFile)
	}
	if config.linkBind != "" {
		// The same node also carries the Hub→engine data-plane bridge: the
		// Hub holds exactly one tailnet node, and both device directions
		// ride it (spec 63). The bridge accepts a numbered Tailnet :8192
		// destination only and listens only on loopback.
		linkListener, err := net.Listen("tcp", config.linkBind)
		if err != nil {
			return err
		}
		defer linkListener.Close()
		linkHandler := hubLinkHandler(config.instanceID, node.DialCompat)
		if config.linkFault != "" {
			faulty, target := linkHandler, config.linkFault
			linkHandler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if _, err := os.Stat(target); err == nil {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				faulty.ServeHTTP(w, r)
			})
		}
		linkServer := &http.Server{Handler: linkHandler, ReadHeaderTimeout: 10 * time.Second}
		defer linkServer.Close()
		go func() { _ = linkServer.Serve(linkListener) }()
		log.Printf("hub-ingress: engine link on %s", config.linkBind)
	}
	log.Printf("hub-ingress: device surface on %s:%s for %s", node.Address(), config.listen, config.upstream)
	return forwardTLS(listener, config.upstream, certificate)
}

// forwardTLS terminates TLS on the tailnet listener and splices each session
// byte-for-byte to the Hub's device-surface listener. WebSocket upgrades ride
// the same splice untouched; no header is added, and none is trusted.
func forwardTLS(listener net.Listener, upstream string, certificate tls.Certificate) error {
	tlsConfig := &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}
	for {
		accepted, err := listener.Accept()
		if err != nil {
			return err
		}
		go serveIngressSession(accepted, upstream, tlsConfig)
	}
}

func serveIngressSession(accepted net.Conn, upstream string, tlsConfig *tls.Config) {
	defer accepted.Close()
	session := tls.Server(accepted, tlsConfig)
	if err := session.HandshakeContext(context.Background()); err != nil {
		return
	}
	defer session.Close()
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	target, err := dialer.DialContext(context.Background(), "tcp", upstream)
	if err != nil {
		return
	}
	defer target.Close()
	done := make(chan struct{}, 2)
	splice := func(from, to net.Conn) {
		_, _ = io.Copy(to, from)
		done <- struct{}{}
	}
	go splice(session, target)
	go splice(target, session)
	<-done
}
