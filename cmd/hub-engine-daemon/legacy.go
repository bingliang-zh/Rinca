package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
)

// Import only from the installing user's known private directories. The launcher
// stops the old services first. Leave the originals available for rollback.
func importLegacy(root string, cfg *runtimeConfig) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	if root != filepath.Join(home, ".rinca", "engine") {
		return nil
	}
	pairs := filepath.Join(root, "pairings")
	if info, err := os.Lstat(pairs); err == nil {
		if !info.IsDir() || !privateDir(pairs) {
			return errors.New("unsafe pairings directory")
		}
		// A previous run completed import but may not have written runtime.json.
		if entries, err := os.ReadDir(pairs); err != nil || len(entries) > 0 {
			return errors.New("pairings exist without runtime.json; restore runtime.json before reinstalling")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	stage, err := os.MkdirTemp(root, ".import-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	var restriction *bool
	for _, legacy := range []string{".hub-engine-daemon", ".hub-engine-daemon-managed", ".hub-engine-daemon-desktop"} {
		old := filepath.Join(home, legacy)
		if _, err := os.Lstat(old); os.IsNotExist(err) {
			continue
		}
		if !privateDir(old) {
			return fmt.Errorf("expected private legacy directory: %s", old)
		}
		worker, bind := false, ""
		if legacy == ".hub-engine-daemon-desktop" {
			var c struct {
				MonitorOnly                  bool
				Bind, Name, Memory, Services string
			}
			b, err := readPrivate(filepath.Join(old, "runtime.json"), 16384)
			if err == nil {
				if json.Unmarshal(b, &c) != nil {
					return errors.New("invalid legacy desktop settings")
				}
				worker, bind = c.MonitorOnly, c.Bind
				cfg.Name = valueOr(c.Name, cfg.Name)
				cfg.Memory = valueOr(c.Memory, cfg.Memory)
				cfg.Services = valueOr(c.Services, cfg.Services)
			} else if !os.IsNotExist(err) {
				return err
			}
		} else {
			settings := "runtime.env"
			if legacy == ".hub-engine-daemon" {
				settings = "hub-engine-daemon.env"
			}
			b, err := readPrivate(filepath.Join(old, settings), 16384)
			if err != nil && !os.IsNotExist(err) {
				return err
			}
			for _, line := range strings.Split(string(b), "\n") {
				k, v, _ := strings.Cut(line, "=")
				switch k {
				case "HUB_ENGINE_MONITOR_ONLY":
					worker = v == "1"
				case "HUB_ENGINE_BIND":
					bind = v
				case "HARDWARE_MEMORY_ARCHITECTURE":
					cfg.Memory = valueOr(v, cfg.Memory)
				}
			}
		}
		if restriction != nil && worker != *restriction {
			return errors.New("legacy runtimes disagree on monitor-only policy; reconcile before importing")
		}
		restriction = &worker
		cfg.MonitorOnly = worker || cfg.MonitorOnly
		if err := importPrimary(old, stage, bind, cfg); err != nil {
			return err
		}
		for _, kind := range []string{"pairings", "lan-pairings"} {
			src := filepath.Join(old, kind)
			if _, err := os.Lstat(src); os.IsNotExist(err) {
				continue
			}
			if !privateDir(src) {
				return errors.New("unsafe legacy pairing directory")
			}
			entries, err := os.ReadDir(src)
			if err != nil {
				return err
			}
			for _, entry := range entries {
				if !entry.IsDir() {
					continue
				}
				id := entry.Name()
				if kind == "lan-pairings" {
					id = "lan-" + id
				}
				if err := copyPrivateTree(filepath.Join(src, entry.Name()), filepath.Join(stage, id)); err != nil {
					return err
				}
			}
		}
	}
	if err := importServiceConfig(home, root); err != nil {
		return err
	}
	if entries, err := os.ReadDir(stage); err != nil || len(entries) == 0 {
		return err
	}
	if err := os.Remove(pairs); err != nil && !os.IsNotExist(err) {
		return err
	}
	return os.Rename(stage, pairs)
}

func importPrimary(old, stage, bind string, cfg *runtimeConfig) error {
	data, err := readPrivate(filepath.Join(old, "enrollment.json"), 4096)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var state enrollState
	origin := primaryLANOrigin(old)
	if json.Unmarshal(data, &state) != nil || !deviceTokenPattern.MatchString(state.DeviceToken) || state.DialURL != "" || origin == "" {
		return errors.New("cannot identify legacy LAN registration")
	}
	p := lanSlot{Origin: origin, Generation: lanSecret(), Name: cfg.Name, DataToken: lanSecret()}
	if !cfg.MonitorOnly {
		ip, err := netip.ParseAddr(bind)
		if err != nil || !ip.Is4() || !ip.IsPrivate() {
			return errors.New("invalid legacy LAN address")
		}
		token, err := readPrivate(filepath.Join(old, "data-token"), 512)
		if err != nil {
			return err
		}
		p.DataToken = strings.TrimSpace(string(token))
		p.Bind = bind
		if !credentialPattern.MatchString(p.DataToken) {
			return errors.New("invalid legacy LAN credentials")
		}
	}
	dir := filepath.Join(stage, "lan-"+lanID(origin))
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	if err := writePrivate(filepath.Join(dir, "lan.json"), body); err != nil {
		return err
	}
	return writePrivate(filepath.Join(dir, p.Generation+".json"), data)
}

func importServiceConfig(home, root string) error {
	dest := filepath.Join(root, "engine-services.json")
	for _, src := range []string{filepath.Join(home, ".config", "rinca", "engine-services.json"), filepath.Join(home, ".hub-engine-daemon-desktop", "engine-services.json")} {
		data, err := readPrivate(src, 1<<20)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		current, err := readPrivate(dest, 1<<20)
		if os.IsNotExist(err) {
			if err := writePrivate(dest, data); err != nil {
				return err
			}
			continue
		}
		if err != nil || !bytes.Equal(data, current) {
			return errors.New("conflicting engine-services.json files; reconcile before importing")
		}
	}
	return nil
}

func copyPrivateTree(src, dst string) error {
	if err := os.Mkdir(dst, 0700); err != nil {
		return err
	}
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		from, to := filepath.Join(src, entry.Name()), filepath.Join(dst, entry.Name())
		if entry.IsDir() {
			if err := copyPrivateTree(from, to); err != nil {
				return err
			}
			continue
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("unexpected legacy file: %s", from)
		}
		in, err := os.Open(from)
		if err != nil {
			return err
		}
		out, err := os.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			in.Close()
			return err
		}
		_, err = io.Copy(out, in)
		in.Close()
		closeErr := out.Close()
		if err != nil {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}
