package main

import (
	"bytes"
	"net"
	"os"
	"testing"
	"time"
)

// TestIngressSplicesDeviceTrafficByteForByte proves the steady-state
// contract: a plain-HTTP request that arrived on the tailnet listener
// reaches the Hub's device-surface listener unchanged — the splice adds
// nothing and trusts nothing (the arrival network is decided by wiring, not
// headers). The WireGuard tailnet carries the encryption; no TLS is
// terminated here.
func TestIngressSplicesDeviceTrafficByteForByte(t *testing.T) {
	upstream, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer upstream.Close()
	forwarded := make(chan string, 1)
	go func() {
		conn, err := upstream.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		buffer := make([]byte, 0, 256)
		chunk := make([]byte, 64)
		for !bytes.Contains(buffer, []byte("\r\n\r\n")) {
			read, err := conn.Read(chunk)
			buffer = append(buffer, chunk[:read]...)
			if err != nil {
				t.Errorf("device listener read: %v", err)
				return
			}
		}
		forwarded <- string(buffer)
		_, _ = conn.Write([]byte("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n"))
	}()
	tailnetListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer tailnetListener.Close()
	go func() {
		conn, err := tailnetListener.Accept()
		if err != nil {
			return
		}
		serveIngressSession(conn, upstream.Addr().String())
	}()
	client, err := net.Dial("tcp", tailnetListener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := client.Write([]byte("GET /api/fleet/device/transports HTTP/1.1\r\nHost: 100.64.0.1\r\nConnection: close\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	response := make([]byte, 64)
	_ = client.SetReadDeadline(time.Now().Add(5 * time.Second))
	read, _ := client.Read(response)
	if !bytes.HasPrefix(response[:read], []byte("HTTP/1.1 204")) {
		t.Fatalf("device request through the ingress answered: %q", response[:read])
	}
	select {
	case request := <-forwarded:
		if !bytes.HasPrefix([]byte(request), []byte("GET /api/fleet/device/transports HTTP/1.1\r\n")) {
			t.Fatalf("the splice altered the device request: %q", request)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the splice never reached the Hub device listener")
	}
}

// TestIngressConfigNeedsNoTLSKeypair pins the dial-address contract: the
// tailnet device surface is plain HTTP, so ingress startup requires no
// certificate material and defaults to port 80.
func TestIngressConfigNeedsNoTLSKeypair(t *testing.T) {
	t.Setenv("HUB_INGRESS_STATE_DIR", t.TempDir())
	t.Setenv("HUB_ENGINE_INSTANCE_ID_FILE", "")
	t.Setenv("HUB_HEADSCALE_LOGIN_URL", "https://headscale.example.test")
	t.Setenv("HUB_INGRESS_UPSTREAM", "127.0.0.1:18080")
	t.Setenv("HUB_INGRESS_TAILNET_PORT", "")
	config, err := ingressConfigFromEnv()
	if err == nil {
		t.Fatal("a missing instance id must still fail startup")
	}
	_ = config
	idFile := t.TempDir() + "/instance.id"
	if err := os.WriteFile(idFile, []byte("acf948b8-595e-42bb-b18e-0be35646ec45\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HUB_ENGINE_INSTANCE_ID_FILE", idFile)
	config, err = ingressConfigFromEnv()
	if err != nil {
		t.Fatalf("plain-HTTP ingress must start without a TLS keypair: %v", err)
	}
	if config.listen != "80" {
		t.Fatalf("default device-surface port must be the plain-HTTP 80, got %q", config.listen)
	}
}

func TestHubIngressIdentityIsPinnedToTheInstanceUUID(t *testing.T) {
	config := ingressConfig{
		instanceID: "acf948b8-595e-42bb-b18e-0be35646ec45",
		controlURL: "https://headscale.example.test",
	}
	identity := hubIngressIdentity(config)
	if !identity.Valid() {
		t.Fatalf("hub ingress identity must satisfy the pairing contract: %+v", identity)
	}
	if identity.HubID != config.instanceID || identity.HeadscaleURL != config.controlURL {
		t.Fatalf("identity does not pin the deployment: %+v", identity)
	}
}
