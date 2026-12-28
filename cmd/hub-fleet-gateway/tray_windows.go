//go:build traygui

package main

import (
	"log"
	"os"

	"github.com/bingliang-zh/Rinca/internal/wintray"
)

func init() { entrypoint = trayMain }

func trayMain(_ []string) error {
	state, err := NewState(gatewayHome())
	if err != nil {
		return err
	}
	file, err := os.OpenFile(state.path("gateway.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer file.Close()
	log.SetOutput(file)
	config, err := state.LoadConfig()
	if err != nil {
		log.Print(err)
		return err
	}
	g, err := NewGateway(state, config)
	if err != nil {
		log.Print(err)
		return err
	}
	err = wintray.Run(wintray.App{
		Class: "RincaGatewayTray", Title: "Rinca Gateway", Icon: wintray.Fleet, Serve: g.Serve,
		Status: func() []wintray.Hub {
			g.mu.Lock()
			defer g.mu.Unlock()
			var hubs []wintray.Hub
			for _, h := range config.Hubs {
				c := g.connections[h.URL]
				hubs = append(hubs, wintray.Hub{Name: h.URL, Online: c != nil && c.Online()})
			}
			return hubs
		},
		Reconnect: func() {
			g.mu.Lock()
			defer g.mu.Unlock()
			for _, c := range g.connections {
				c.Reconnect()
			}
		},
	})
	if err != nil {
		log.Print(err)
	}
	return err
}
