#!/usr/bin/env python3
"""Serve miner safety metrics and the GPU occupancy gate.

The memory / PSI / swap gates were removed (December 2026): the native
miner binary owns memory safety through its built-in MemAvailable guard.
This service still samples memory and PSI for telemetry only. Inference
coexistence is decided exclusively by the GPU occupancy monitor
(spark_guard.GpuMonitor): foreign GPU processes make the guard busy and the
miner yields. No inference health URL is probed anymore.
"""

import argparse
from collections import deque
import json
import math
import os
from pathlib import Path
import signal
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from miner_config import load, path_of

GIB = 1 << 30


def read_available(text):
    for line in text.splitlines():
        if line.startswith("MemAvailable:"):
            return int(line.split()[1]) * 1024
    raise ValueError("MemAvailable missing")


def read_psi(text):
    for line in text.splitlines():
        if line.startswith("some "):
            value = float(next(x.split("=")[1] for x in line.split() if x.startswith("avg10=")))
            if math.isfinite(value) and value >= 0:
                return value
    raise ValueError("memory PSI unavailable")


def read_swap(text):
    values = dict(line.split() for line in text.splitlines() if line.startswith(("pswpin ", "pswpout ")))
    return int(values["pswpin"]), int(values["pswpout"])


class SwapPressure:
    """Ignore tiny background reclaim; yield at 1 MiB swapped out in five seconds."""

    def __init__(self, page_size=None):
        self.page_size = page_size or os.sysconf("SC_PAGE_SIZE")
        self.previous = None
        self.events = deque()
        self.until = 0.0
        self.bytes_5s = 0

    def observe(self, now, current):
        previous = self.previous
        self.previous = current
        if previous is not None:
            if any(new < old for old, new in zip(previous, current)):
                self.events.clear()
                self.until = now + 30
            elif current[1] > previous[1]:
                self.events.append((now, (current[1] - previous[1]) * self.page_size))
        while self.events and self.events[0][0] <= now - 5:
            self.events.popleft()
        self.bytes_5s = sum(size for _, size in self.events)
        if self.bytes_5s >= 1 << 20:
            self.until = now + 30
        return now < self.until


def decision(available, psi, *, held=False, recent_swap=False):
    """Rank the reasons to stay off. The memory / PSI / swap gates were
    removed (December 2026): the native miner binary owns memory safety
    through its own MemAvailable guard. available and psi are still sampled
    below and reported as telemetry only. The GPU occupancy gate is applied
    separately by the watchdog monitor snapshot."""
    if held:
        return "manual_hold"
    return "idle"


class Guard:
    def __init__(self, runtime):
        self.runtime = Path(runtime)
        self.lock = threading.Lock()
        self.stop = threading.Event()
        self.swap_pressure = SwapPressure()
        self.state = {"reason": "starting", "busy": True, "updated_monotonic": 0.0}

    def sample(self):
        now = time.monotonic()
        state = {"busy": True, "reason": "telemetry_unavailable", "updated_monotonic": now}
        try:
            available = read_available(Path("/proc/meminfo").read_text())
            psi = read_psi(Path("/proc/pressure/memory").read_text())
            swap = read_swap(Path("/proc/vmstat").read_text())
            recent_swap = self.swap_pressure.observe(now, swap)
            reason = decision(
                available, psi,
                held=(self.runtime / "hold").exists(),
                recent_swap=recent_swap,
            )
            state.update(
                busy=reason != "idle", reason=reason, available_gib=available / GIB,
                psi_some_avg10=psi,
                swapout_bytes_5s=self.swap_pressure.bytes_5s,
            )
        except Exception as exc:
            # Memory/PSI/proc telemetry itself failed: fail closed.
            state["error_type"] = type(exc).__name__
        with self.lock:
            previous = self.state["reason"]
            self.state = state
        if previous != state["reason"]:
            print(json.dumps({"at": time.time(), **state}), flush=True)
        # The state file contains no payout identity or credentials. A write
        # failure must not kill the sampler: snapshot() fails closed on stale
        # state, so the miner still cannot start.
        try:
            temporary = self.runtime / "status.tmp"
            temporary.write_text(json.dumps(state) + "\n")
            temporary.replace(self.runtime / "status.json")
        except OSError:
            pass

    def snapshot(self):
        with self.lock:
            state = dict(self.state)
        if time.monotonic() - state["updated_monotonic"] > STALE_AFTER_S:
            state.update(busy=True, reason="telemetry_stale")
        return state

    def run(self):
        while not self.stop.is_set():
            start = time.monotonic()
            self.sample()
            self.stop.wait(max(0.01, 0.1 - (time.monotonic() - start)))


# Sampling period is 0.1 s; GPU sampling keeps its own state fresh for up to
# FAIL_GRACE_S, so this staleness bound must stay above that grace window.
STALE_AFTER_S = 12.0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config")
    parser.add_argument("--runtime")
    parser.add_argument("--port", type=int)
    args = parser.parse_args()
    config = load(args.config)
    args.runtime = args.runtime or str(path_of(
        config, "guard_runtime_dir", "/run/pearl-spark-guard"))
    args.port = args.port or config.get("guard_port", 4079)
    Path(args.runtime).mkdir(parents=True, exist_ok=True)
    guard = Guard(args.runtime)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            state = guard.snapshot()
            if self.path == "/metrics":
                body = (
                    f"vllm:num_requests_running {int(state['busy'])}\n"
                    "vllm:num_requests_waiting 0\n"
                ).encode()
                content_type = "text/plain"
            elif self.path == "/status":
                body = json.dumps(state).encode()
                content_type = "application/json"
            else:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    signal.signal(signal.SIGTERM, lambda *_args: os._exit(0))
    threading.Thread(target=guard.run, daemon=True).start()
    server.serve_forever(poll_interval=0.1)


if __name__ == "__main__":
    main()
