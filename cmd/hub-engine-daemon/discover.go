package main

import (
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"sort"
	"time"

	"github.com/bingliang-zh/Rinca/internal/devicecompat"
)

// discoverLocalProfile never takes the observed model name as a destination.
// It reads only the loopback ports declared in the local profile table.
func discoverLocalProfile(profiles map[string]*devicecompat.CompatProfile, models func(int) []string) []string {
	cache := make(map[int][]string)
	var fallback, matches []string
	aliasPorts := make(map[int]bool)
	for id, profile := range profiles {
		names, seen := cache[profile.UpstreamPort]
		if !seen {
			names = models(profile.UpstreamPort)
			cache[profile.UpstreamPort] = names
		}
		for _, name := range names {
			if _, alias := profile.ModelIDRewrites[name]; alias {
				matches = append(matches, id)
				aliasPorts[profile.UpstreamPort] = true
				break
			}
		}
		for _, name := range names {
			if _, known := profile.ContextLengths[name]; known {
				fallback = append(fallback, id)
				break
			}
		}
	}
	// Distinct engines can be up on different ports. A native name only
	// disambiguates shared canonical model names on the same port.
	for _, id := range fallback {
		if !aliasPorts[profiles[id].UpstreamPort] {
			matches = append(matches, id)
		}
	}
	sort.Strings(matches)
	return matches
}

func runningProfiles(host devicecompat.HostID) ([]string, error) {
	profiles, err := devicecompat.ResolveHost(host)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{},
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	matches := discoverLocalProfile(profiles, func(port int) []string {
		response, err := client.Get(fmt.Sprintf("http://127.0.0.1:%d/v1/models", port))
		if err != nil {
			return nil
		}
		defer response.Body.Close()
		if response.StatusCode != http.StatusOK {
			return nil
		}
		var listing struct {
			Data []struct{ ID string } `json:"data"`
		}
		if err := json.NewDecoder(io.LimitReader(response.Body, 1024*1024)).Decode(&listing); err != nil {
			return nil
		}
		names := make([]string, 0, len(listing.Data))
		for _, model := range listing.Data {
			names = append(names, model.ID)
		}
		return names
	})
	return matches, nil
}

func runDiscoverCLI() {
	matches, err := runningProfiles(devicecompat.HostID(os.Getenv("HUB_ENGINE_HOST")))
	if err != nil {
		log.Fatal(err)
	}
	if len(matches) != 1 {
		log.Fatalf("cannot identify a single supported loopback engine (matches: %v); set HUB_ENGINE_STATIC_PROFILE explicitly", matches)
	}
	fmt.Println(matches[0])
}
