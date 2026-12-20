package hardwaremonitor

import (
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CPU power comes from the kernel RAPL (Running Average Power Limit)
// interface: /sys/class/powercap/intel-rapl:* exposes one energy counter per
// CPU package, and subdomains (intel-rapl:N:M) nest inside their parent so
// they must not be summed. The collector reports watts averaged over the poll
// interval, which needs the previous counter sample; like CPU utilization,
// the first poll after start carries no power reading.

// raplSample is one remembered package counter reading.
type raplSample struct {
	energyUJ    uint64
	maxEnergyUJ uint64
}

// raplReading is one counter poll: per-package samples plus the wall clock.
type raplReading struct {
	at        time.Time
	packages  map[string]raplSample
}

// CPUPowerDrawWatts returns the package power in watts averaged over the
// interval since the previous poll, or nil when the host exposes no readable
// energy counter (yet).
func (c *Collector) CPUPowerDrawWatts() *float64 {
	c.raplMu.Lock()
	defer c.raplMu.Unlock()

	now := time.Now()
	packages, readable := c.readRaplCounters()
	if !readable {
		return nil
	}
	previous := c.raplPrevious
	c.raplPrevious = &raplReading{at: now, packages: packages}
	if previous == nil {
		return nil
	}
	elapsed := now.Sub(previous.at)
	if elapsed <= 0 {
		return nil
	}

	var deltaUJ float64
	for id, current := range packages {
		before, ok := previous.packages[id]
		if !ok {
			// A package that appeared mid-run has no baseline; skip it so a
			// hotplug never fabricates a huge average.
			continue
		}
		delta := float64(current.energyUJ) - float64(before.energyUJ)
		if delta < 0 {
			// The counter wrapped past its maximum range; reconstruct the
			// true delta rather than reporting a negative average.
			if current.maxEnergyUJ == 0 {
				continue
			}
			wrapped := float64(current.maxEnergyUJ) - float64(before.energyUJ) + float64(current.energyUJ)
			if wrapped <= 0 {
				continue
			}
			delta = wrapped
		}
		deltaUJ += delta
	}
	if deltaUJ <= 0 {
		return nil
	}
	watts := deltaUJ / 1e6 / elapsed.Seconds()
	if math.IsNaN(watts) || math.IsInf(watts, 0) || watts < 0 {
		return nil
	}
	return &watts
}

// readRaplCounters reads every top-level package counter. readable is false
// when the interface is absent entirely (non-Intel hosts, restricted roots);
// individual unreadable packages are dropped so one locked domain does not
// poison the sum. When a direct read is permission-denied, the same fixed
// path is retried through `sudo -n cat`: hardened hosts run the agent as an
// unprivileged user, and root-owned sysfs counters are otherwise invisible.
// The path is compiled from collector constants, never request data.
func (c *Collector) readRaplCounters() (map[string]raplSample, bool) {
	root := c.Path("sys/class/powercap")
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, false
	}
	type domain struct {
		id         string
		namePath   string
		energyPath string
		maxPath    string
	}
	var domains []domain
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, "intel-rapl:") {
			continue
		}
		// Top-level packages are intel-rapl:N; subdomains add another colon.
		if strings.Count(name, ":") != 1 {
			continue
		}
		domains = append(domains, domain{
			id:         name,
			namePath:   filepath.Join(root, name, "name"),
			energyPath: filepath.Join(root, name, "energy_uj"),
			maxPath:    filepath.Join(root, name, "max_energy_range_uj"),
		})
	}
	if len(domains) == 0 {
		return nil, false
	}
	sort.Slice(domains, func(i, j int) bool { return domains[i].id < domains[j].id })

	packages := map[string]raplSample{}
	anyPresent := false
	for _, d := range domains {
		nameText, err := readText(d.namePath)
		if err != nil {
			continue
		}
		energyText, err := readText(d.energyPath)
		if err != nil {
			if !os.IsPermission(err) {
				continue
			}
			energyText, err = readTextSudo(d.energyPath)
			if err != nil {
				continue
			}
		}
		energy, err := strconv.ParseUint(strings.TrimSpace(energyText), 10, 64)
		if err != nil {
			continue
		}
		maxEnergy := uint64(0)
		if maxText, err := readText(d.maxPath); err == nil {
			if parsed, err := strconv.ParseUint(strings.TrimSpace(maxText), 10, 64); err == nil {
				maxEnergy = parsed
			}
		}
		anyPresent = true
		// Key by counter name plus sysfs id: two sockets can share a name
		// ("package-0" is per-die), and the id is stable across polls.
		id := strings.TrimSpace(nameText) + ":" + d.id
		packages[id] = raplSample{energyUJ: energy, maxEnergyUJ: maxEnergy}
	}
	if !anyPresent {
		return nil, false
	}
	return packages, true
}

// readTextSudo reads one fixed sysfs path through passwordless sudo.
func readTextSudo(path string) (string, error) {
	out, err := exec.Command("sudo", "-n", "cat", path).Output()
	if err != nil {
		return "", err
	}
	return string(out), nil
}
