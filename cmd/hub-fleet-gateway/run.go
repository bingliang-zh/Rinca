// `hub-fleet-gateway run` — the steady state of a fleet device (spec 62, 63).
//
// For every configured Hub pairing the gateway:
//
//   - resolves the address its device requests must use: the dial address the
//     Hub published at redeem for an auth-on Hub, reached through the
//     pairing's own embedded tailnet node; the configured URL for an auth-off
//     Hub, reached directly. Neither falls back to the other (spec 63);
//   - discovers transports, checks the protocol version, and holds one
//     authenticated WebSocket device connection with jittered backoff;
//   - publishes `gateway.revision` the moment a connection opens, and
//     `sessions.changed` / `reply.completed` while it lives;
//   - answers Pi session requests from managed Pi worker sidecars.
//
// An authoritative 401 clears exactly that pairing's credential and stops its
// dial loop with a re-enroll hint; other Hubs keep running (spec 63).

package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"

	"github.com/bingliang-zh/Rinca/internal/fleetgateway"
)

// Gateway is the running gateway: one ops handler plus one device connection
// per configured Hub pairing.
type Gateway struct {
	state     *State
	catalog   *fleetgateway.PiSessions
	ops       *fleetgateway.Ops
	node      *tailnetService
	publisher *fleetgateway.SessionChangePublisher

	mu          sync.Mutex
	connections map[string]*fleetgateway.Connection
}

// NewGateway assembles the gateway from the state directory: the Pi session
// catalog, the worker factory that launches the unchanged sidecar, and the ops
// handler that owns session state.
func NewGateway(state *State, config Config) (*Gateway, error) {
	agentDir := config.AgentDirectory
	if agentDir == "" {
		agentDir = defaultAgentDirectory()
	}
	catalog := fleetgateway.NewPiSessions(agentDir)
	gateway := &Gateway{
		state:       state,
		catalog:     catalog,
		node:        newStateNode(state),
		connections: map[string]*fleetgateway.Connection{},
	}
	launcher := fleetgateway.PtyLauncher{}
	workingDirectory := config.workingDirectory()
	newWorker := func(cwd, sessionFile string) (fleetgateway.PiWorker, error) {
		return fleetgateway.NewWorker(fleetgateway.WorkerConfig{
			AppDir:      state.AppDirectory,
			Cwd:         cwd,
			SessionFile: sessionFile,
			NodePath:    config.NodePath,
		}, launcher), nil
	}
	gateway.ops = fleetgateway.NewOps(fleetgateway.OpsOptions{
		WorkingDirectory: func() string { return workingDirectory },
		Catalog:          catalog,
		KanbanDBPath:     filepath.Join(state.Home, "kanban.db"),
		NewWorker:        newWorker,
		OnSessionsChanged: func() {
			gateway.publish("sessions.changed", nil)
		},
		OnReplyCompleted: func(session, completionID string) {
			gateway.publish("reply.completed", map[string]any{"session": session, "completionId": completionID})
		},
	})
	gateway.publisher = fleetgateway.NewSessionChangePublisher(catalog.SessionsDir(), func() {
		gateway.publish("sessions.changed", nil)
	})
	return gateway, nil
}

// defaultAgentDirectory is Pi's agent directory: PI_CODING_AGENT_DIR when the
// user moved it, otherwise ~/.pi/agent.
func defaultAgentDirectory() string {
	if value := os.Getenv("PI_CODING_AGENT_DIR"); value != "" {
		return value
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".pi", "agent")
}

// publish delivers one gateway-level event to every connected Hub.
func (g *Gateway) publish(op string, fields map[string]any) {
	g.mu.Lock()
	connections := make([]*fleetgateway.Connection, 0, len(g.connections))
	for _, connection := range g.connections {
		connections = append(connections, connection)
	}
	g.mu.Unlock()
	for _, connection := range connections {
		connection.Publish(op, fields)
	}
}

// Serve connects every configured pairing and stays up until ctx ends.
func (g *Gateway) Serve(ctx context.Context) error {
	config, err := g.state.LoadConfig()
	if err != nil {
		return err
	}
	if len(config.Hubs) == 0 {
		return errNoHubConfigured
	}
	pairings, err := g.state.LoadPairings()
	if err != nil {
		return err
	}
	revision := gatewayRevision(g.state)
	var wg sync.WaitGroup
	for _, hub := range config.Hubs {
		pairing := pairings[hub.URL]
		if pairing == nil || !fleetgateway.ValidDeviceToken(pairing.DeviceToken) {
			log.Printf("hub %s has no device credential; enroll again with a fresh enrollment token", hub.URL)
			continue
		}
		pairing.BootstrapURL = hub.URL
		hubURL := pairing.deviceURL(hub.URL)
		route, err := g.node.Route(ctx, pairing)
		if err != nil {
			log.Printf("hub %s could not reach its tailnet node: %v", hub.URL, err)
			continue
		}
		connection := fleetgateway.NewConnection(hubURL, hub.Protocol, route, revision, g.ops)
		connection.OnConnect = upgradeConnectionSignal(g.state.Home, hub.URL)
		g.mu.Lock()
		if previous := g.connections[hub.URL]; previous != nil {
			previous.Close()
		}
		g.connections[hub.URL] = connection
		g.mu.Unlock()
		wg.Add(1)
		go func(bootstrapURL, hubURL string, connection *fleetgateway.Connection, pairing *Pairing) {
			defer wg.Done()
			err := connection.Serve(ctx, pairing.DeviceToken)
			if errors.Is(err, fleetgateway.ErrCredentialRetired) {
				// An authoritative invalidation clears only this Hub's local
				// credential; the pairing's embedded tailnet node is retained
				// for the next enrollment (spec 63).
				if err := g.state.ClearPairing(bootstrapURL); err != nil {
					log.Printf("hub %s: could not clear the retired device credential", hubURL)
					return
				}
				log.Printf("hub %s: the Hub retired this device credential; enroll again with a fresh enrollment token", hubURL)
				return
			}
			if err != nil && !errors.Is(err, context.Canceled) {
				log.Printf("hub %s stopped dialing: %v", hubURL, err)
			}
		}(hub.URL, hubURL, connection, pairing)
	}
	go func() {
		if g.catalog != nil {
			_, _ = g.catalog.ListAll()
		}
	}()
	go func() { _ = g.publisher.Run(ctx) }()
	<-ctx.Done()
	g.ops.Stop()
	g.node.Close()
	wg.Wait()
	return ctx.Err()
}

// runCLI is the `hub-fleet-gateway run` subcommand.
func runCLI(state *State, args []string) error {
	if len(args) > 0 {
		return errors.New("usage: hub-fleet-gateway run")
	}
	config, err := state.LoadConfig()
	if err != nil {
		return err
	}
	gateway, err := NewGateway(state, config)
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	err = gateway.Serve(ctx)
	if errors.Is(err, context.Canceled) {
		return nil
	}
	return err
}
