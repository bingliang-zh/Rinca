#!/usr/bin/env python3
"""Serve Spark miner safety and external GPU activity metrics.

The GPU occupancy monitor is the only inference/coexistence signal: any
foreign process using SM time on the GPU makes the guard busy and the miner
yields. Transient nvidia-smi quirks (intermittent malformed pmon rows on GB10)
tolerate a grace window before failing closed.
"""
import json
import os
from pathlib import Path
import subprocess
import threading
import time

CGROUP = Path('/sys/fs/cgroup/system.slice/pearl-spark-miner.service/cgroup.procs')
MAX_AGE = 12.0
FAIL_GRACE_S = 10.0
CAPABILITY = Path('/home/bl/Services/miner-watchdog/gpu-capability.json')


def parse_pmon(text, own_pids):
    """Return (foreign active processes, has numerical SM telemetry).

    Malformed rows from a flaky nvidia-smi invocation are skipped instead of
    discarding the whole sample; a sample with no parsable GPU rows at all
    still raises so the caller can apply the failure grace window.

    On GB10 the driver reports '-' for every SM column while the GPU is
    completely idle: well-formed process rows with non-numeric SM are a
    valid idle observation, not a sampling failure. A sample only raises
    when no well-formed process row (valid pid and type column) is present.
    """
    if '# gpu' not in text or '# Idx' not in text:
        raise ValueError('Missing pmon headers')
    active, numeric, rows = [], False, 0
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        fields = line.split()
        if len(fields) < 5 or fields[0] != '0':
            continue
        if fields[1] == '-':
            continue
        try:
            pid = int(fields[1])
        except ValueError:
            continue
        if fields[2] not in ('C', 'G', 'C+', 'G+'):
            continue
        rows += 1
        sm = fields[3]
        if sm == '-':
            continue
        try:
            value = int(sm)
        except ValueError:
            continue
        if not 0 <= value <= 100:
            continue
        numeric = True
        if pid not in own_pids and value > 0:
            active.append({'pid': pid, 'sm': value})
    if rows == 0 and not numeric:
        raise ValueError('No parsable pmon rows observed')
    return active, numeric


class GpuMonitor:
    def __init__(self):
        self.lock = threading.Lock()
        self.state = {'busy': True, 'reason': 'gpu_monitor_starting', 'updated': 0.0}
        self.identity = None
        self.ever_numeric = False
        try:
            self.identity = subprocess.run(
                ['nvidia-smi', '-i', '0', '--query-gpu=uuid,driver_version',
                 '--format=csv,noheader,nounits'], capture_output=True, text=True,
                timeout=3, check=True).stdout.strip()
            if not self.identity or len(self.identity.split(',')) != 2:
                self.identity = None
            if self.identity and json.loads(CAPABILITY.read_text()) == {'identity': self.identity}:
                self.ever_numeric = True
        except (OSError, ValueError, subprocess.SubprocessError):
            pass

    def sample(self):
        own = {int(pid) for pid in CGROUP.read_text().split()}
        if not own:
            raise ValueError('Miner cgroup is empty')
        result = subprocess.run(['nvidia-smi', 'pmon', '-i', '0', '-s', 'u', '-d', '1', '-c', '1'],
                                capture_output=True, text=True, timeout=3, check=True)
        active, numeric = parse_pmon(result.stdout, own)
        if not self.identity:
            raise ValueError('GPU identity unavailable')
        if numeric and not self.ever_numeric:
            temporary = CAPABILITY.with_suffix('.tmp')
            temporary.write_text(json.dumps({'identity': self.identity}) + '\n')
            os.chmod(temporary, 0o600)
            temporary.replace(CAPABILITY)
            self.ever_numeric = True
        if not self.ever_numeric:
            raise ValueError('No numeric GPU process utilization observed')
        return {'busy': bool(active), 'reason': 'foreign_gpu_activity' if active else 'idle',
                'processes': active, 'updated': time.monotonic()}

    def run(self):
        while True:
            started = time.monotonic()
            try:
                state = self.sample()
                failure = None
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                state, failure = None, error
            with self.lock:
                previous = self.state
                if state is not None:
                    self.state = state
                elif (previous.get('reason') != 'gpu_monitor_unavailable'
                        and time.monotonic() - previous['updated'] > FAIL_GRACE_S):
                    # Grace window on transient sampling failures elapsed: the
                    # last good reading is too old to trust; fail closed.
                    self.state = {'busy': True, 'reason': 'gpu_monitor_unavailable',
                                  'error': type(failure).__name__,
                                  'updated': previous['updated']}
                else:
                    state = previous
            if state is not None and (
                    state['reason'], state.get('processes')) != (
                    previous['reason'], previous.get('processes')):
                print(json.dumps({'source': 'miner-watchdog', **state}), flush=True)
            time.sleep(max(0.05, 1.0 - (time.monotonic() - started)))

    def snapshot(self):
        with self.lock:
            state = dict(self.state)
        if time.monotonic() - state['updated'] > MAX_AGE:
            state.update(busy=True, reason='gpu_monitor_stale')
        return state


def main():
    import tensorfold_guard
    monitor = GpuMonitor()
    original = tensorfold_guard.Guard.snapshot

    def snapshot(guard):
        state = original(guard)
        gpu = monitor.snapshot()
        state['gpu_monitor'] = gpu
        if gpu['busy']:
            state.update(busy=True, reason=gpu['reason'])
        return state

    tensorfold_guard.Guard.snapshot = snapshot
    threading.Thread(target=monitor.run, daemon=True).start()
    tensorfold_guard.main()


if __name__ == '__main__':
    main()
