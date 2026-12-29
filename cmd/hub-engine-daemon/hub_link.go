package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"os"
	"path"
	"strings"
	"time"

	"github.com/bingliang-zh/Rinca/internal/enginetailnet"
)

const linkPrefix = "/__engine_link/"

func runHubLinkCLI() {
	id := os.Getenv("HUB_ENGINE_LINK_HUB_ID")
	if file := os.Getenv("HUB_ENGINE_LINK_HUB_ID_FILE"); file != "" {
		contents, err := readPrivate(file, 100)
		if err != nil {
			log.Fatal("Engine Hub link could not read the private instance ID")
		}
		id = strings.TrimSpace(string(contents))
	}
	identity := enginetailnet.Identity{
		HubID: id, EnrollmentID: id,
		BootstrapURL: os.Getenv("HUB_ENGINE_LINK_BOOTSTRAP_ORIGIN"),
		HeadscaleURL: os.Getenv("HUB_ENGINE_LINK_HEADSCALE_ORIGIN"),
	}
	addr, err := netip.ParseAddrPort(env("HUB_ENGINE_LINK_BIND", "127.0.0.1:9193"))
	if err != nil || !addr.Addr().IsLoopback() || !identity.Valid() {
		log.Fatal("Engine Hub link requires a pairing identity, HTTPS Hub and Headscale origins, and a loopback listener")
	}
	var key string
	if file := os.Getenv("HUB_ENGINE_LINK_JOIN_KEY_FILE"); file != "" {
		contents, err := readPrivate(file, 512)
		if err != nil {
			log.Fatal("Engine Hub link could not read its private join key")
		}
		key = strings.TrimSpace(string(contents))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	node, err := enginetailnet.Open(ctx, os.Getenv("HUB_ENGINE_LINK_STATE_DIR"), identity, key)
	cancel()
	if err != nil {
		log.Fatal(err)
	}
	defer node.Close()
	listener, err := net.Listen("tcp", addr.String())
	if err != nil {
		log.Fatal(err)
	}
	defer listener.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+linkPrefix+id+"/ready", func(w http.ResponseWriter, r *http.Request) {
		if !node.Ready(r.Context()) {
			http.Error(w, "paired Tailnet unavailable", http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(node.Address().String()))
	})
	mux.Handle("/", hubLinkHandler(id, node.Dial))
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	if err := server.Serve(listener); err != nil {
		log.Fatal(err)
	}
}

// The Hub and its link share a network namespace. The link accepts a numbered
// Tailnet destination only, and listens only on loopback; neither Host nor a
// proxy environment variable can select any other destination or transport.
func hubLinkHandler(hubID string, dial func(context.Context, netip.AddrPort) (net.Conn, error)) http.Handler {
	prefix := linkPrefix + hubID + "/"
	allowed := netip.MustParsePrefix("100.64.0.0/10")
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			dst, err := netip.ParseAddrPort(address)
			if network != "tcp" || err != nil || !allowed.Contains(dst.Addr()) || dst.Port() != 8192 {
				return nil, errors.New("invalid managed engine destination")
			}
			return dial(ctx, dst)
		},
		ResponseHeaderTimeout: 90 * time.Second,
	}
	proxy := &httputil.ReverseProxy{
		Transport: transport,
		Rewrite: func(out *httputil.ProxyRequest) {
			target, _ := linkDestination(out.In, prefix, allowed)
			out.Out.URL.Scheme = "http"
			out.Out.URL.Host = target.String()
			out.Out.Host = target.String()
			out.Out.URL.Path = linkUpstreamPath(out.In.URL.Path, prefix)
			out.Out.URL.RawPath = ""
		},
		ModifyResponse: func(response *http.Response) error {
			if response.StatusCode >= 300 && response.StatusCode < 400 && response.StatusCode != http.StatusNotModified {
				return errors.New("managed engine redirects are disabled")
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "paired Tailnet unavailable", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete, http.MethodHead, http.MethodOptions:
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if _, err := linkDestination(r, prefix, allowed); err != nil {
			http.NotFound(w, r)
			return
		}
		proxy.ServeHTTP(w, r)
	})
}

func linkUpstreamPath(requestPath, prefix string) string {
	_, rest, _ := strings.Cut(strings.TrimPrefix(requestPath, prefix), "/")
	return "/" + rest
}

func linkDestination(r *http.Request, prefix string, allowed netip.Prefix) (netip.AddrPort, error) {
	rawPath := r.URL.Path
	clean := path.Clean(rawPath)
	if !strings.HasPrefix(rawPath, prefix) || r.URL.RawPath != "" || (clean != rawPath && clean+"/" != rawPath) || r.URL.IsAbs() {
		return netip.AddrPort{}, errors.New("invalid managed engine path")
	}
	address, suffix, ok := strings.Cut(strings.TrimPrefix(rawPath, prefix), "/")
	ip, err := netip.ParseAddr(address)
	if !ok || suffix == "" || err != nil || !allowed.Contains(ip) {
		return netip.AddrPort{}, errors.New("invalid managed engine address")
	}
	return netip.AddrPortFrom(ip, 8192), nil
}
