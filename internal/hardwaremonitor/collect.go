// Package hardwaremonitor collects the read-only physical telemetry one Hub
// target reports per poll. Every probe reads a fixed kernel interface and no
// mutation, shell, or arbitrary-file API is exposed.
package hardwaremonitor

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	monitorv1 "github.com/bingliang-zh/Rinca/proto/gen/hub/hardware/monitor/v1"
)

// APIVersion is the snapshot contract version the Hub accepts.
const APIVersion = 1

// Config describes the environment the agent runs in.
type Config struct {
	// RootFS re-roots every probe, used by the Docker sidecar form where the
	// host root is mounted read-only.
	RootFS string
	// MemoryArchitecture classifies whether GPU and host memory are shared.
	MemoryArchitecture monitorv1.MemoryArchitecture
}

// Collector keeps state that needs two polls, such as CPU counter deltas.
type Collector struct {
	cfg Config

	cpuMu       sync.Mutex
	cpuPrevious []uint64

	raplMu       sync.Mutex
	raplPrevious *raplReading

	nvidiaMu    sync.Mutex
	nvidiaKnown map[string][]monitorv1.AcceleratorField
}

// NewCollector builds a collector for the given configuration.
func NewCollector(cfg Config) *Collector {
	return &Collector{cfg: cfg, nvidiaKnown: map[string][]monitorv1.AcceleratorField{}}
}

// Path resolves a host-relative path under the optional root prefix.
func (c *Collector) Path(relative string) string {
	if c.cfg.RootFS != "" {
		return c.cfg.RootFS + "/" + strings.TrimPrefix(relative, "/")
	}
	return "/" + strings.TrimPrefix(relative, "/")
}

func (c *Collector) readText(relative string) (string, error) {
	return readText(c.Path(relative))
}

func readText(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// Error is one collection failure. The Hub only shows codes from its own
// allowlist, so codes stay short and stable.
type Error struct {
	Component string
	Code      string
}

// Snapshot is one telemetry sample.
type Snapshot struct {
	Version      int
	SampledAt    float64
	Host         Host
	CPU          CPU
	Memory       Memory
	Filesystems  []Filesystem
	Accelerators []Accelerator
	Temperatures []Temperature
	Errors       []Error
}

// Host holds identity and uptime counters.
type Host struct {
	BootID        string
	UptimeSeconds *float64
}

// CPU holds core count, load counters, and the package power average.
type CPU struct {
	LogicalCores         uint32
	UtilizationPercent   *float64
	Load1, Load5, Load15 *float64
	// Package power in watts averaged over the poll interval; nil on the
	// first poll and on hosts without a readable energy counter.
	PowerDrawWatts *float64
}

// Memory holds the host memory architecture and usage counters.
type Memory struct {
	Architecture monitorv1.MemoryArchitecture
	UsedBytes    *float64
	TotalBytes   *float64
}

// Filesystem holds capacity for one local block-device mount.
type Filesystem struct {
	ID         string
	Label      string
	MountPoint string
	UsedBytes  float64
	TotalBytes float64
}

// Accelerator holds one GPU row from the vendor collector.
type Accelerator struct {
	ID                   string
	Name                 string
	MemoryPool           monitorv1.AcceleratorMemoryPool
	SupportedFields      []monitorv1.AcceleratorField
	MemoryUsedBytes      *float64
	MemoryTotalBytes     *float64
	UtilizationPercent   *float64
	TemperatureC         *float64
	BoardPowerDrawWatts  *float64
	BoardPowerLimitWatts *float64
}

// Temperature holds one hwmon sensor reading.
type Temperature struct {
	ID            string
	Label         string
	ComponentType monitorv1.TemperatureComponent
	TemperatureC  *float64
	WarningC      *float64
	CriticalC     *float64
}

var remoteFilesystems = map[string]bool{
	"9p": true, "afs": true, "ceph": true, "cifs": true, "davfs": true,
	"fuse.sshfs": true, "glusterfs": true, "nfs": true, "nfs4": true,
	"smb3": true, "sshfs": true,
}

var pseudoFilesystems = map[string]bool{
	"autofs": true, "bpf": true, "cgroup": true, "cgroup2": true, "configfs": true,
	"debugfs": true, "devpts": true, "devtmpfs": true, "efivarfs": true, "fusectl": true,
	"hugetlbfs": true, "mqueue": true, "nsfs": true, "overlay": true, "proc": true,
	"pstore": true, "ramfs": true, "securityfs": true, "squashfs": true, "sysfs": true,
	"tmpfs": true, "tracefs": true,
}

var nvidiaFields = []string{
	"uuid", "name", "utilization.gpu", "temperature.gpu", "power.draw",
	"power.limit", "memory.used", "memory.total",
}

var controlChars = regexp.MustCompile(`[\x00-\x1f\x7f]+`)
var whitespace = regexp.MustCompile(`\s+`)

// SafeText normalizes untrusted text so it stays a single bounded line.
func SafeText(value, fallback string, limit int) string {
	cleaned := whitespace.ReplaceAllString(controlChars.ReplaceAllString(value, " "), " ")
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" {
		cleaned = fallback
	}
	if limit > 0 && len(cleaned) > limit {
		cleaned = cleaned[:limit]
	}
	return cleaned
}

// ParseNumber converts a collector value, treating vendor placeholders as
// missing instead of zero.
func ParseNumber(raw string) (float64, bool) {
	cleaned := strings.TrimSpace(raw)
	switch strings.ToLower(cleaned) {
	case "", "n/a", "na", "not supported", "[n/a]":
		return 0, false
	}
	value, err := strconv.ParseFloat(cleaned, 64)
	if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, false
	}
	return value, true
}

func finite(value float64) *float64 {
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return nil
	}
	return &value
}

// CoreCount reports logical CPU count from the kernel, falling back to the
// runtime's own view.
func (c *Collector) CoreCount() uint32 {
	if text, err := c.readText("proc/cpuinfo"); err == nil {
		count := 0
		for _, line := range strings.Split(text, "\n") {
			name := strings.TrimSpace(strings.SplitN(line, ":", 2)[0])
			if strings.EqualFold(name, "processor") {
				count++
			}
		}
		if count > 0 {
			return uint32(count)
		}
	}
	if n := uint32(runtimeNumCPU()); n > 0 {
		return n
	}
	return 1
}

// runtimeNumCPU is indirected so tests can pin the fallback.
var runtimeNumCPU = numCPU

// HostMetrics reads boot identity and uptime.
func (c *Collector) HostMetrics() (Host, error) {
	if c.desktop() {
		return desktopHost()
	}
	bootID := "unknown"
	if text, err := c.readText("proc/sys/kernel/random/boot_id"); err == nil {
		bootID = SafeText(text, "unknown", 64)
	}
	text, err := c.readText("proc/uptime")
	if err != nil {
		return Host{}, fmt.Errorf("uptime is unavailable")
	}
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return Host{}, fmt.Errorf("uptime is unavailable")
	}
	uptime, ok := ParseNumber(fields[0])
	if !ok {
		return Host{}, fmt.Errorf("uptime is unavailable")
	}
	return Host{BootID: bootID, UptimeSeconds: &uptime}, nil
}

// CPUMetrics reads aggregate utilization, which needs a previous sample.
func (c *Collector) CPUMetrics() (CPU, []Error) {
	if c.desktop() {
		return desktopCPU()
	}
	var errors []Error
	cores := c.CoreCount()
	cpu := CPU{LogicalCores: cores}
	text, err := c.readText("proc/stat")
	if err != nil {
		errors = append(errors, Error{Component: "cpu", Code: "read_failed"})
		return cpu, errors
	}
	utilization := c.parseProcStat(text)
	if utilization == nil {
		errors = append(errors, Error{Component: "cpu", Code: "warmup"})
	}
	cpu.UtilizationPercent = utilization
	loadText, err := c.readText("proc/loadavg")
	if err != nil {
		errors = append(errors, Error{Component: "cpu", Code: "read_failed"})
		return cpu, errors
	}
	values := strings.Fields(loadText)
	if len(values) < 3 {
		return cpu, append(errors, Error{Component: "cpu", Code: "read_failed"})
	}
	targets := []*float64{cpu.Load1, cpu.Load5, cpu.Load15}
	parsed := make([]*float64, 3)
	for i := range targets {
		value, ok := ParseNumber(values[i])
		if !ok {
			return cpu, append(errors, Error{Component: "cpu", Code: "read_failed"})
		}
		parsed[i] = &value
	}
	cpu.Load1, cpu.Load5, cpu.Load15 = parsed[0], parsed[1], parsed[2]
	return cpu, errors
}

func (c *Collector) parseProcStat(text string) *float64 {
	var line string
	for _, candidate := range strings.Split(text, "\n") {
		if strings.HasPrefix(candidate, "cpu ") {
			line = candidate
			break
		}
	}
	fields := strings.Fields(line)
	if len(fields) < 6 {
		return nil
	}
	values := make([]uint64, 0, 10)
	for _, field := range fields[1:] {
		if len(values) == 10 {
			break
		}
		value, err := strconv.ParseUint(field, 10, 64)
		if err != nil {
			return nil
		}
		values = append(values, value)
	}
	if len(values) < 5 {
		return nil
	}
	c.cpuMu.Lock()
	defer c.cpuMu.Unlock()
	previous := c.cpuPrevious
	c.cpuPrevious = values
	if previous == nil || len(previous) != len(values) {
		return nil
	}
	var total, idle uint64
	for i := range values {
		delta := values[i] - previous[i]
		if previous[i] > values[i] {
			delta = 0
		}
		total += delta
		if i == 3 || i == 4 {
			idle += delta
		}
	}
	if total == 0 {
		return nil
	}
	utilization := 100.0 * float64(total-idle) / float64(total)
	if utilization > 100 {
		utilization = 100
	}
	if utilization < 0 {
		utilization = 0
	}
	return &utilization
}

// MemoryMetrics reads host memory usage.
func (c *Collector) MemoryMetrics() (Memory, error) {
	if c.desktop() {
		return c.desktopMemory()
	}
	text, err := c.readText("proc/meminfo")
	if err != nil {
		return Memory{Architecture: c.cfg.MemoryArchitecture}, fmt.Errorf("memory counters are missing")
	}
	total, available := -1, -1
	for _, line := range strings.Split(text, "\n") {
		key, rest, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		digits := regexp.MustCompile(`\d+`).FindString(rest)
		if digits == "" {
			continue
		}
		value, err := strconv.ParseInt(digits, 10, 64)
		if err != nil {
			continue
		}
		value *= 1024
		switch strings.TrimSpace(key) {
		case "MemTotal":
			total = int(value)
		case "MemAvailable":
			available = int(value)
		}
	}
	if total <= 0 || available < 0 {
		return Memory{Architecture: c.cfg.MemoryArchitecture}, fmt.Errorf("memory counters are missing")
	}
	used := total - available
	if used > total {
		used = total
	}
	if used < 0 {
		used = 0
	}
	usedFloat, totalFloat := float64(used), float64(total)
	return Memory{
		Architecture: c.cfg.MemoryArchitecture,
		UsedBytes:    &usedFloat,
		TotalBytes:   &totalFloat,
	}, nil
}

// FilesystemUsage is one mount's capacity.
type FilesystemUsage struct{ Total, Used, Available float64 }

var mountEscapes = strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)

// StatfsUsage reports capacity for a mount point.
func StatfsUsage(mountPoint string) (FilesystemUsage, error) {
	total, available, err := mountCapacity(mountPoint)
	if err != nil {
		return FilesystemUsage{}, err
	}
	used := total - available
	if used > total {
		used = total
	}
	if used < 0 {
		used = 0
	}
	return FilesystemUsage{Total: total, Used: used, Available: available}, nil
}

// Filesystems lists local block-device mounts, stable across agent restarts by
// preferring the device UUID as identity.
func (c *Collector) Filesystems() ([]Filesystem, []Error) {
	if c.desktop() {
		return desktopFilesystems()
	}
	relative := "proc/self/mountinfo"
	if c.cfg.RootFS != "" {
		relative = "proc/1/mountinfo"
	}
	text, err := c.readText(relative)
	if err != nil {
		return nil, []Error{{Component: "filesystems", Code: "read_failed"}}
	}
	return c.parseMountinfo(text), nil
}

func (c *Collector) parseMountinfo(text string) []Filesystem {
	sysDevRoot := c.Path("sys/dev/block")
	rows := []Filesystem{}
	seen := map[string]bool{}
	for _, line := range strings.Split(text, "\n") {
		left, right, found := strings.Cut(line, " - ")
		if !found {
			continue
		}
		fields := strings.Fields(left)
		filesystem := strings.Fields(right)
		if len(fields) < 6 || len(filesystem) < 2 {
			continue
		}
		majorMinor := fields[2]
		mountPoint := mountEscapes.Replace(fields[4])
		kind := strings.ToLower(filesystem[0])
		if remoteFilesystems[kind] || pseudoFilesystems[kind] || strings.HasPrefix(majorMinor, "0:") {
			continue
		}
		if _, err := os.Stat(filepath.Join(sysDevRoot, majorMinor)); err != nil {
			continue
		}
		id := c.filesystemID(majorMinor, sysDevRoot)
		if seen[id] {
			continue
		}
		usage, err := c.usageFor(mountPoint)
		if err != nil || usage.Total <= 0 {
			continue
		}
		seen[id] = true
		rows = append(rows, Filesystem{
			ID:         id,
			Label:      SafeText(mountPoint, "Local filesystem", 80),
			MountPoint: mountPoint,
			UsedBytes:  usage.Used,
			TotalBytes: usage.Total,
		})
	}
	return rows
}

// usageFor is indirected so tests can pin capacities.
var usageFor = StatfsUsage

func (c *Collector) usageFor(mountPoint string) (FilesystemUsage, error) {
	if c.cfg.RootFS != "" {
		return usageFor(c.cfg.RootFS + mountPoint)
	}
	return usageFor(mountPoint)
}

func (c *Collector) filesystemID(majorMinor, sysDevRoot string) string {
	resolved, err := filepath.EvalSymlinks(filepath.Join(sysDevRoot, majorMinor))
	if err == nil {
		deviceName := filepath.Base(resolved)
		uuidRoot := c.Path("dev/disk/by-uuid")
		if entries, err := os.ReadDir(uuidRoot); err == nil {
			names := make([]string, 0, len(entries))
			for _, entry := range entries {
				names = append(names, entry.Name())
			}
			sort.Strings(names)
			for _, name := range names {
				target, err := filepath.EvalSymlinks(filepath.Join(uuidRoot, name))
				if err != nil {
					continue
				}
				if filepath.Base(target) == deviceName {
					return "uuid:" + SafeText(name, "", 128)
				}
			}
		}
	}
	return "block:" + majorMinor
}

// nvidiaArgs is the vendor CLI argv. The query must keep its leading dashes:
// nvidia-smi exits 255 on the bare "query-gpu=" spelling, which is otherwise
// indistinguishable from a host without a GPU.
func nvidiaArgs() []string {
	return []string{
		"--query-gpu=" + strings.Join(nvidiaFields, ","),
		"--format=csv,noheader,nounits",
	}
}

// Accelerators reads GPU telemetry through the vendor CLI when present.
func (c *Collector) Accelerators() ([]Accelerator, []Error) {
	return c.AcceleratorsContext(context.Background())
}

// AcceleratorsContext bounds the driver query on the control request path.
func (c *Collector) AcceleratorsContext(ctx context.Context) ([]Accelerator, []Error) {
	cmd := exec.CommandContext(ctx, "nvidia-smi", nvidiaArgs()...)
	configureProbe(cmd)
	cmd.WaitDelay = 200 * time.Millisecond
	out, err := cmd.Output()
	if runtime.GOOS == "darwin" && cmd.Err != nil {
		return nil, nil
	}
	if err != nil {
		return nil, []Error{{Component: "accelerators", Code: "collector_unavailable"}}
	}
	return c.ParseNvidiaCSV(string(out)), nil
}

// ParseNvidiaCSV converts vendor CSV rows into accelerator readings.
//
// Capability reporting is remembered per device id across polls because a
// driver can omit a field on some samples; the reported list stays in the
// canonical order below so two collectors never disagree on ordering.
func (c *Collector) ParseNvidiaCSV(text string) []Accelerator {
	devices := []Accelerator{}
	unified := c.cfg.MemoryArchitecture == monitorv1.MemoryArchitecture_MEMORY_ARCHITECTURE_UNIFIED
	for _, line := range strings.Split(text, "\n") {
		values := strings.Split(line, ",")
		if len(values) != len(nvidiaFields) {
			continue
		}
		for i := range values {
			values[i] = strings.TrimSpace(values[i])
		}
		utilization, hasUtilization := ParseNumber(values[2])
		temperature, hasTemperature := ParseNumber(values[3])
		power, hasPower := ParseNumber(values[4])
		powerLimit, hasPowerLimit := ParseNumber(values[5])
		memoryUsed, hasMemoryUsed := ParseNumber(values[6])
		memoryTotal, hasMemoryTotal := ParseNumber(values[7])

		device := Accelerator{
			ID:         SafeText(values[0], fmt.Sprintf("gpu-%d", len(devices)), 128),
			Name:       SafeText(values[1], "NVIDIA accelerator", 80),
			MemoryPool: monitorv1.AcceleratorMemoryPool_ACCELERATOR_MEMORY_POOL_DEDICATED,
		}
		if unified {
			device.MemoryPool = monitorv1.AcceleratorMemoryPool_ACCELERATOR_MEMORY_POOL_HOST_UNIFIED
		}
		if hasUtilization {
			device.UtilizationPercent = finite(utilization)
		}
		if hasTemperature {
			device.TemperatureC = finite(temperature)
		}
		if hasPower {
			device.BoardPowerDrawWatts = finite(power)
		}
		if hasPowerLimit {
			device.BoardPowerLimitWatts = finite(powerLimit)
		}
		if !unified && hasMemoryUsed && hasMemoryTotal {
			used := math.Trunc(memoryUsed * 1024 * 1024)
			total := math.Trunc(memoryTotal * 1024 * 1024)
			device.MemoryUsedBytes = &used
			device.MemoryTotalBytes = &total
		}
		observed := []monitorv1.AcceleratorField{}
		if hasUtilization {
			observed = append(observed, monitorv1.AcceleratorField_ACCELERATOR_FIELD_UTILIZATION_PERCENT)
		}
		if hasTemperature {
			observed = append(observed, monitorv1.AcceleratorField_ACCELERATOR_FIELD_TEMPERATURE_C)
		}
		if hasPower {
			observed = append(observed, monitorv1.AcceleratorField_ACCELERATOR_FIELD_BOARD_POWER_DRAW_WATTS)
		}
		if hasPowerLimit {
			observed = append(observed, monitorv1.AcceleratorField_ACCELERATOR_FIELD_BOARD_POWER_LIMIT_WATTS)
		}
		if device.MemoryUsedBytes != nil && device.MemoryTotalBytes != nil {
			observed = append(observed,
				monitorv1.AcceleratorField_ACCELERATOR_FIELD_MEMORY_USED_BYTES,
				monitorv1.AcceleratorField_ACCELERATOR_FIELD_MEMORY_TOTAL_BYTES)
		}
		device.SupportedFields = c.rememberCapabilities(device.ID, observed)
		devices = append(devices, device)
	}
	return devices
}

// canonicalAcceleratorFields is the contract order for capability reporting.
var canonicalAcceleratorFields = []monitorv1.AcceleratorField{
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_UTILIZATION_PERCENT,
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_TEMPERATURE_C,
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_BOARD_POWER_DRAW_WATTS,
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_BOARD_POWER_LIMIT_WATTS,
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_MEMORY_USED_BYTES,
	monitorv1.AcceleratorField_ACCELERATOR_FIELD_MEMORY_TOTAL_BYTES,
}

// rememberCapabilities folds one sample into the per-device capability set and
// returns the merged set in canonical order.
func (c *Collector) rememberCapabilities(id string, observed []monitorv1.AcceleratorField) []monitorv1.AcceleratorField {
	c.nvidiaMu.Lock()
	defer c.nvidiaMu.Unlock()
	seen := map[monitorv1.AcceleratorField]bool{}
	for _, field := range c.nvidiaKnown[id] {
		seen[field] = true
	}
	for _, field := range observed {
		seen[field] = true
	}
	ordered := make([]monitorv1.AcceleratorField, 0, len(canonicalAcceleratorFields))
	for _, field := range canonicalAcceleratorFields {
		if seen[field] {
			ordered = append(ordered, field)
		}
	}
	c.nvidiaKnown[id] = ordered
	result := make([]monitorv1.AcceleratorField, len(ordered))
	copy(result, ordered)
	return result
}

// Temperatures reads hwmon sensors, skipping the vendor GPU driver because its
// sensors already arrive through the accelerator collector.
func (c *Collector) Temperatures() []Temperature {
	root := c.Path("sys/class/hwmon")
	entries, err := os.ReadDir(root)
	if err != nil {
		return []Temperature{}
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	rows := []Temperature{}
	usedIDs := map[string]bool{}
	for _, name := range names {
		if !strings.HasPrefix(name, "hwmon") {
			continue
		}
		dir := filepath.Join(root, name)
		sensorName := "sensor"
		if text, err := readText(filepath.Join(dir, "name")); err == nil {
			sensorName = SafeText(text, "sensor", 80)
		}
		if strings.HasPrefix(strings.ToLower(sensorName), "nvidia") {
			continue
		}
		deviceHint := ""
		if target, err := filepath.EvalSymlinks(filepath.Join(dir, "device")); err == nil {
			deviceHint = filepath.Base(target)
		}
		baseSource := sensorName
		if deviceHint != "" {
			baseSource = deviceHint
		}
		baseID := strings.ToLower(strings.ReplaceAll(SafeText(baseSource, "sensor", 80), " ", "-"))
		inputs, err := filepath.Glob(filepath.Join(dir, "temp*_input"))
		if err != nil {
			continue
		}
		sort.Strings(inputs)
		for _, inputPath := range inputs {
			matches := regexp.MustCompile(`^(temp\d+)_input$`).FindStringSubmatch(filepath.Base(inputPath))
			if matches == nil {
				continue
			}
			channel := matches[1]
			value := temperatureValue(inputPath)
			if value == nil {
				continue
			}
			label := strings.ToUpper(channel)
			if text, err := readText(filepath.Join(dir, channel+"_label")); err == nil {
				label = SafeText(text, strings.ToUpper(channel), 80)
			}
			sensorID := baseID + ":" + channel
			suffix := 2
			for usedIDs[sensorID] {
				sensorID = fmt.Sprintf("%s-%d:%s", baseID, suffix, channel)
				suffix++
			}
			usedIDs[sensorID] = true
			prefix := strings.ToUpper(sensorName)
			switch strings.ToLower(sensorName) {
			case "nvme":
				prefix = "NVMe"
			case "coretemp", "k10temp":
				prefix = "CPU"
			default:
				if len(sensorName) > 5 {
					prefix = sensorName
				}
			}
			rows = append(rows, Temperature{
				ID:            sensorID,
				Label:         SafeText(prefix+" · "+label, "Temperature", 80),
				ComponentType: temperatureComponent(sensorName, label),
				TemperatureC:  value,
				WarningC:      temperatureValue(filepath.Join(dir, channel+"_max")),
				CriticalC:     temperatureValue(filepath.Join(dir, channel+"_crit")),
			})
		}
	}
	return rows
}

func temperatureValue(path string) *float64 {
	text, err := readText(path)
	if err != nil {
		return nil
	}
	value, ok := ParseNumber(text)
	if !ok {
		return nil
	}
	if math.Abs(value) > 500 {
		value /= 1000
	}
	if value < -100 || value > 250 {
		return nil
	}
	return &value
}

func temperatureComponent(name, label string) monitorv1.TemperatureComponent {
	normalized := strings.ToLower(name + " " + label)
	for _, token := range []string{"nvme", "ssd", "drive", "disk"} {
		if strings.Contains(normalized, token) {
			return monitorv1.TemperatureComponent_TEMPERATURE_COMPONENT_STORAGE
		}
	}
	for _, token := range []string{"cpu", "coretemp", "k10temp", "soc"} {
		if strings.Contains(normalized, token) {
			return monitorv1.TemperatureComponent_TEMPERATURE_COMPONENT_CPU
		}
	}
	for _, token := range []string{"board", "pch", "acpi", "motherboard"} {
		if strings.Contains(normalized, token) {
			return monitorv1.TemperatureComponent_TEMPERATURE_COMPONENT_MAINBOARD
		}
	}
	return monitorv1.TemperatureComponent_TEMPERATURE_COMPONENT_OTHER
}

// Snapshot collects every component, recording per-component failures instead
// of failing the whole poll.
func (c *Collector) Snapshot() Snapshot {
	snapshot := Snapshot{
		Version:      APIVersion,
		SampledAt:    float64(time.Now().UnixMilli()),
		Filesystems:  []Filesystem{},
		Accelerators: []Accelerator{},
		Temperatures: []Temperature{},
		Errors:       []Error{},
	}
	host, err := c.HostMetrics()
	if err != nil {
		host = Host{BootID: "unknown"}
		snapshot.Errors = append(snapshot.Errors, Error{Component: "host", Code: "read_failed"})
	}
	snapshot.Host = host

	cpu, cpuErrors := c.CPUMetrics()
	cpu.PowerDrawWatts = c.CPUPowerDrawWatts()
	snapshot.Errors = append(snapshot.Errors, cpuErrors...)
	snapshot.CPU = cpu

	memory, err := c.MemoryMetrics()
	if err != nil {
		memory = Memory{Architecture: c.cfg.MemoryArchitecture}
		snapshot.Errors = append(snapshot.Errors, Error{Component: "memory", Code: "read_failed"})
	}
	snapshot.Memory = memory

	filesystems, filesystemErrors := c.Filesystems()
	snapshot.Errors = append(snapshot.Errors, filesystemErrors...)
	if filesystems != nil {
		snapshot.Filesystems = filesystems
	}

	accelerators, acceleratorErrors := c.Accelerators()
	snapshot.Errors = append(snapshot.Errors, acceleratorErrors...)
	if accelerators != nil {
		snapshot.Accelerators = accelerators
	}

	snapshot.Temperatures = c.Temperatures()
	return snapshot
}

// Message converts a collected snapshot into the contract message used by both
// encodings.
func (c *Collector) Message() *monitorv1.Snapshot {
	snapshot := c.Snapshot()
	message := &monitorv1.Snapshot{
		Version:   uint32(snapshot.Version),
		SampledAt: snapshot.SampledAt,
		Host:      &monitorv1.HostMetrics{BootId: snapshot.Host.BootID, UptimeSeconds: snapshot.Host.UptimeSeconds},
		Cpu: &monitorv1.CpuMetrics{
			LogicalCores:       snapshot.CPU.LogicalCores,
			UtilizationPercent: snapshot.CPU.UtilizationPercent,
			Load1:              snapshot.CPU.Load1,
			Load5:              snapshot.CPU.Load5,
			Load15:             snapshot.CPU.Load15,
			PowerDrawWatts:     snapshot.CPU.PowerDrawWatts,
		},
		Memory: &monitorv1.MemoryMetrics{
			Architecture: snapshot.Memory.Architecture,
			UsedBytes:    snapshot.Memory.UsedBytes,
			TotalBytes:   snapshot.Memory.TotalBytes,
		},
	}
	for _, item := range snapshot.Filesystems {
		message.Filesystems = append(message.Filesystems, &monitorv1.FilesystemUsage{
			Id: item.ID, Label: item.Label, MountPoint: item.MountPoint,
			UsedBytes: item.UsedBytes, TotalBytes: item.TotalBytes,
		})
	}
	for _, item := range snapshot.Accelerators {
		message.Accelerators = append(message.Accelerators, &monitorv1.AcceleratorUsage{
			Id: item.ID, Name: item.Name, MemoryPool: item.MemoryPool, SupportedFields: item.SupportedFields,
			MemoryUsedBytes: item.MemoryUsedBytes, MemoryTotalBytes: item.MemoryTotalBytes,
			UtilizationPercent: item.UtilizationPercent, TemperatureC: item.TemperatureC,
			BoardPowerDrawWatts: item.BoardPowerDrawWatts, BoardPowerLimitWatts: item.BoardPowerLimitWatts,
		})
	}
	for _, item := range snapshot.Temperatures {
		message.Temperatures = append(message.Temperatures, &monitorv1.TemperatureReading{
			Id: item.ID, Label: item.Label, ComponentType: item.ComponentType,
			TemperatureC: item.TemperatureC, WarningC: item.WarningC, CriticalC: item.CriticalC,
		})
	}
	for _, item := range snapshot.Errors {
		message.Errors = append(message.Errors, &monitorv1.CollectionError{Component: item.Component, Code: item.Code})
	}
	return message
}
