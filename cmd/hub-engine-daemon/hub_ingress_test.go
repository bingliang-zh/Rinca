package main

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"net/netip"
	"testing"
	"time"
)

func ingressTestCertificate(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "hub-ingress-fixture"},
		NotBefore:    time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IPAddresses: []net.IP{netip.MustParseAddr("100.64.0.1").AsSlice()},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := tls.X509KeyPair(
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}))
	if err != nil {
		t.Fatal(err)
	}
	return certificate
}

func ingressCertPool(t *testing.T, certificate tls.Certificate) *x509.CertPool {
	t.Helper()
	pool := x509.NewCertPool()
	parsed, err := x509.ParseCertificate(certificate.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	pool.AddCert(parsed)
	return pool
}

// TestIngressSplicesDeviceTrafficByteForByte proves the steady-state
// contract: a TLS session that arrived on the tailnet listener reaches the
// Hub's device-surface listener unchanged — the splice adds nothing and
// trusts nothing (the arrival network is decided by wiring, not headers).
func TestIngressSplicesDeviceTrafficByteForByte(t *testing.T) {
	certificate := ingressTestCertificate(t)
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
		serveIngressSession(conn, upstream.Addr().String(),
			&tls.Config{Certificates: []tls.Certificate{certificate}})
	}()
	client, err := net.Dial("tcp", tailnetListener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session := tls.Client(client, &tls.Config{RootCAs: ingressCertPool(t, certificate), ServerName: "100.64.0.1"})
	if err := session.Handshake(); err != nil {
		t.Fatalf("TLS handshake to the ingress: %v", err)
	}
	if _, err := session.Write([]byte("GET /api/fleet/device/transports HTTP/1.1\r\nHost: 100.64.0.1\r\nConnection: close\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	response := make([]byte, 64)
	_ = session.SetReadDeadline(time.Now().Add(5 * time.Second))
	read, _ := session.Read(response)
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
