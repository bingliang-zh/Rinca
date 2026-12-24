package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"buf.build/go/protovalidate"
)

// Each LAN origin owns a continuation and a generation-specific state file.
// A delayed 401 from a previous generation can only retire that generation.
type lanSlot struct {
	Origin, Bind, Name, Generation, Fingerprint, Proof, DataToken string
	stateFile                                                     string
}

func lanID(origin string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(origin))) }
func lanSecret() string {
	var b [32]byte
	rand.Read(b[:])
	return base64.RawURLEncoding.EncodeToString(b[:])
}
func validLANOrigin(origin string) bool {
	u, err := url.Parse(origin)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" && u.Scheme+"://"+u.Host == origin
}
func readLANSlot(dir string) (lanSlot, error) {
	var p lanSlot
	if !privateDir(dir) {
		return p, errors.New("LAN slot is not private")
	}
	body, err := readPrivate(filepath.Join(dir, "lan.json"), 4096)
	if err != nil {
		return p, err
	}
	if json.Unmarshal(body, &p) != nil || !validLANOrigin(p.Origin) || filepath.Base(dir) != "lan-"+lanID(p.Origin) || !deviceTokenPattern.MatchString(p.Generation) || !credentialPattern.MatchString(p.DataToken) || (p.Proof != "" && !deviceTokenPattern.MatchString(p.Proof)) {
		return p, errors.New("invalid LAN pairing metadata; preserve the directory for repair")
	}
	if p.Bind != "" {
		ip, err := netip.ParseAddr(p.Bind)
		if err != nil || !ip.Is4() || !ip.IsPrivate() {
			return p, errors.New("invalid LAN listener")
		}
	}
	p.stateFile = filepath.Join(dir, p.Generation+".json")
	return p, nil
}

func (p lanSlot) target() enrollTarget {
	return enrollTarget{HubURL: p.Origin, StateFile: p.stateFile, Hostname: p.Name, Platform: enginePlatform(), MonitorOnly: p.Bind == "", ContinuationProof: p.Proof}
}

// A local file alone cannot distinguish a healthy registration from a Hub reset.
func checkLANRegistration(target enrollTarget) (bool, error) {
	if _, err := readPrivate(target.StateFile, 4096); os.IsNotExist(err) {
		return false, nil
	} else if err != nil {
		return false, err
	}
	state, err := loadEnrollState(target.StateFile)
	if err != nil || state.DialURL != "" || !deviceTokenPattern.MatchString(state.DeviceToken) {
		return false, errors.New("invalid LAN registration; preserve the state and check the Hub before retrying")
	}
	ok, authoritative := verifyEnrollmentStatus(target)
	if !authoritative {
		return false, errors.New("cannot confirm existing registration; check Hub connectivity and retry the same command (nothing replaced)")
	}
	return ok, nil
}

// Legacy Linux and desktop installations retain their primary connection.
// Read only the pinned origin, never shell-source an operator settings file.
func primaryLANOrigin(root string) string {
	if data, err := readPrivate(filepath.Join(root, "runtime.json"), 16384); err == nil {
		var config struct {
			Managed bool
			Hub     string
		}
		if json.Unmarshal(data, &config) == nil && !config.Managed && validLANOrigin(config.Hub) {
			return config.Hub
		}
	}
	data, err := readPrivate(filepath.Join(root, "hub-engine-daemon.env"), 16384)
	if err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if origin, ok := strings.CutPrefix(line, "HUB_ENGINE_HUB_URL="); ok && validLANOrigin(origin) {
				return origin
			}
		}
	}
	return ""
}

func joinLAN(root, origin, token, name string, worker bool) error {
	origin = strings.TrimRight(origin, "/")
	if !validLANOrigin(origin) || !installTokenPattern.MatchString(token) || strings.TrimSpace(name) == "" {
		return errors.New("expected a Hub origin and a fresh Engine Enrollment token")
	}
	if !privateDir(root) {
		return errors.New("daemon installation must be private")
	}
	if primaryLANOrigin(root) == origin {
		ok, err := checkLANRegistration(enrollTarget{HubURL: origin, StateFile: filepath.Join(root, "enrollment.json")})
		if err != nil {
			return err
		}
		if ok {
			fmt.Println("Already enrolled:", origin)
			return nil
		}
	}
	base := filepath.Join(root, "pairings")
	if err := os.MkdirAll(base, 0700); err != nil || !privateDir(base) {
		return errors.New("cannot open private LAN registry")
	}
	dir := filepath.Join(base, "lan-"+lanID(origin))
	if err := os.MkdirAll(dir, 0700); err != nil || !privateDir(dir) {
		return errors.New("cannot open private LAN slot")
	}
	unlock, err := tryPairingLock(dir)
	if err != nil {
		return fmt.Errorf("another installation may be running: %w", err)
	}
	defer unlock()
	p, err := readLANSlot(dir)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if err == nil {
		ok, err := checkLANRegistration(p.target())
		if err != nil {
			return err
		}
		if ok {
			fmt.Println("Already enrolled:", origin)
			return nil
		}
	}
	fingerprint := env("HUB_ENGINE_ENROLLMENT_ID", lanID(token))
	if p.Fingerprint != fingerprint {
		p = lanSlot{Origin: origin, Name: name, Generation: lanSecret(), Fingerprint: fingerprint, Proof: lanSecret(), DataToken: lanSecret()}
		if !worker {
			p.Bind, err = desktopLANAddress(origin)
			if err != nil {
				return err
			}
		}
		p.stateFile = filepath.Join(dir, p.Generation+".json")
	} else if (p.Bind == "") != worker {
		return errors.New("pending LAN capability differs; use the original installation settings")
	}
	// A fresh challenge prevents a stopped service from appearing ready on retry.
	nonce := lanSecret()
	challenge := filepath.Join(dir, "challenge")
	if err := writePrivate(challenge, []byte(p.Generation+nonce)); err != nil {
		return err
	}
	defer os.Remove(challenge)
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if err := writePrivate(filepath.Join(dir, "lan.json"), body); err != nil {
		return err
	}
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(100 * time.Millisecond) {
		ack, _ := readPrivate(filepath.Join(dir, "ready"), 128)
		if string(ack) == nonce {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("daemon did not acknowledge the LAN binding; check service logs and port 8192, then retry the same Hub command (not redeemed)")
		}
	}
	target := p.target()
	target.Token = token
	if !worker {
		target.DataPlane = &enrollDataPlane{BaseURL: "http://" + p.Bind + ":8192", Token: p.DataToken}
	}
	if _, err := Enroll(target); err != nil {
		return fmt.Errorf("%w; retry the original command, or generate a new Engine Enrollment command if expired", err)
	}
	// The receipt and continuation are only needed while the attempt is pending.
	p.Fingerprint = ""
	p.Proof = ""
	if data, err := json.Marshal(p); err == nil {
		if err := writePrivate(filepath.Join(dir, "lan.json"), data); err != nil {
			return err
		}
	}
	fmt.Println("Enrolled:", origin)
	return nil
}

func lanSlots(root string) []lanSlot {
	base := filepath.Join(root, "pairings")
	if !privateDir(base) {
		return nil
	}
	entries, _ := os.ReadDir(base)
	var slots []lanSlot
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), "lan-") {
			if p, err := readLANSlot(filepath.Join(base, entry.Name())); err == nil {
				slots = append(slots, p)
			}
		}
	}
	return slots
}

type lanRuntime struct {
	root, primary string
	worker        bool
	mu            sync.RWMutex
	keys          map[string][]string
}

func newLANRuntime(root, primary string, worker bool) *lanRuntime {
	return &lanRuntime{root: root, primary: primary, worker: worker}
}
func (l *lanRuntime) tokens(bind string) []string {
	l.mu.RLock()
	defer l.mu.RUnlock()
	return l.keys[bind]
}

// One listener per local interface; Tailnet credentials never enter this set.
func (l *lanRuntime) watch(ctx context.Context, s compatSurfaces, v protovalidate.Validator) {
	if !privateDir(l.root) {
		return
	}
	if err := writePrivate(filepath.Join(l.root, "lan-runtime-v1"), []byte("ready\n")); err != nil {
		log.Print("LAN enrollment support unavailable: cannot write runtime marker")
		return
	}
	listeners := map[string]*http.Server{}
	workers := map[string]context.CancelFunc{}
	defer func() {
		for _, stop := range workers {
			stop()
		}
		for _, srv := range listeners {
			srv.Close()
		}
	}()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		keys := map[string][]string{}
		active := map[string]bool{}
		needed := map[string]bool{}
		for _, p := range lanSlots(l.root) {
			if (p.Bind == "") != l.worker {
				continue
			}
			dir := filepath.Dir(p.stateFile)
			challenge, _ := readPrivate(filepath.Join(dir, "challenge"), 128)
			nonce, pending := strings.CutPrefix(string(challenge), p.Generation)
			pending = pending && deviceTokenPattern.MatchString(nonce)
			state, err := readPrivate(p.stateFile, 4096)
			var registration enrollState
			joined := err == nil && json.Unmarshal(state, &registration) == nil && deviceTokenPattern.MatchString(registration.DeviceToken) && registration.DialURL == ""
			if !pending && !joined {
				continue
			}
			if p.Bind != "" && p.Bind != l.primary {
				bind := p.Bind
				needed[bind] = true
				if listeners[bind] == nil {
					ln, err := net.Listen("tcp4", net.JoinHostPort(bind, "8192"))
					if err != nil {
						log.Printf("LAN listener: %v", err)
						continue
					}
					srv := &http.Server{Handler: s.bind(func() []string { return l.tokens(bind) }, nil, nil), ReadHeaderTimeout: 10 * time.Second}
					listeners[bind] = srv
					go func() {
						if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
							log.Printf("LAN listener stopped: %v", err)
						}
					}()
				}
			}
			if pending {
				path := filepath.Join(dir, "ready")
				ack, _ := readPrivate(path, 128)
				if string(ack) != nonce {
					_ = writePrivate(path, []byte(nonce))
				}
			}
			if !joined {
				continue
			}
			active[p.stateFile] = true
			if !l.worker {
				keys[p.Bind] = append(keys[p.Bind], p.DataToken)
			}
			if workers[p.stateFile] == nil {
				child, cancel := context.WithCancel(ctx)
				workers[p.stateFile] = cancel
				go func() { _ = dialHub(child, p.Origin, p.stateFile, s.hardware(), v, nil) }()
			}
		}
		l.mu.Lock()
		l.keys = keys
		l.mu.Unlock()
		for path, stop := range workers {
			if !active[path] {
				stop()
				delete(workers, path)
			}
		}
		for bind, srv := range listeners {
			if !needed[bind] {
				srv.Close()
				delete(listeners, bind)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func lanCommand(args []string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	root := filepath.Dir(exe)
	if args[0] == "hubs" || args[0] == "doctor" {
		fmt.Println("Installation:", root)
		if origin := primaryLANOrigin(root); origin != "" {
			if _, err := readPrivate(filepath.Join(root, "enrollment.json"), 4096); err == nil {
				fmt.Println("LAN", origin, "registered")
			}
		}
		for _, slot := range lanSlots(root) {
			status := "unregistered"
			if _, err := readPrivate(slot.stateFile, 4096); err == nil {
				status = "registered"
			}
			fmt.Println("LAN", slot.Origin, status)
		}
		pairs := filepath.Join(root, "pairings")
		entries, _ := os.ReadDir(pairs)
		for _, entry := range entries {
			dir := filepath.Join(pairs, entry.Name())
			if m, err := readPairingManifest(dir); err == nil {
				status := "unregistered"
				if _, err := readPrivate(filepath.Join(dir, "enrollment.json"), 4096); err == nil {
					status = "registered"
				}
				fmt.Println("Managed", m.Identity.BootstrapURL, status)
			}
		}
		return nil
	}
	origin := os.Getenv("HUB_ENGINE_HUB_URL")
	token := os.Getenv("HUB_ENGINE_ENROLL_TOKEN")
	if len(args) == 2 {
		origin = args[1]
		scanner := bufio.NewScanner(os.Stdin)
		if !scanner.Scan() {
			return errors.New("supply the Engine Enrollment token on stdin")
		}
		token = strings.TrimSpace(scanner.Text())
	} else if len(args) != 1 || origin == "" {
		return errors.New("usage: hub-engine-daemon lan-enroll https://hub.example (one-time token on stdin); or rerun the command from Admin → Engine Enrollment")
	}
	name, err := os.Hostname()
	if err != nil {
		return err
	}
	name, _, _ = strings.Cut(name, ".")
	return joinLAN(root, origin, token, env("HUB_ENGINE_DEVICE_NAME", name), os.Getenv("HUB_ENGINE_MONITOR_ONLY") == "1")
}
