#!/usr/bin/env python3
"""Spark daemon launch, native configuration validation, and explicit Start."""

import argparse
import json
import os
from pathlib import Path
import socket
import subprocess
import time

from miner_config import load, path_of, write_private


def environment(config):
    value = dict(os.environ)
    value.update({
        "HOME": config.get("home", str(Path(config["root"]).parent)),
        "XDG_CONFIG_HOME": str(Path(config["root"]) / "config"),
        "XDG_STATE_HOME": str(Path(config["root"]) / "state"),
        "XDG_RUNTIME_DIR": str(path_of(config, "runtime_dir", "/run/pearl-spark-miner")),
        "SPM_MEMORY_REPORT": str(Path(config["root"]) / "worker-memory.json"),
        "RAYON_NUM_THREADS": "1", "RUST_LOG": "warn",
    })
    if config.get("memory_policy"):
        value["SPM_MEMORY_POLICY"] = config["memory_policy"]
    else:
        value.pop("SPM_MEMORY_POLICY", None)
    return value


def rpc(config, command):
    path = path_of(config, "runtime_dir", "/run/pearl-spark-miner")
    path /= "spark-pearl-miner/control.sock"
    with socket.socket(socket.AF_UNIX) as stream:
        stream.settimeout(2)
        stream.connect(str(path))
        stream.sendall(json.dumps(command).encode() + b"\n")
        with stream.makefile("rb") as reader:
            raw = reader.readline(262145)
    if len(raw) > 262144:
        raise ValueError("Daemon response exceeded the size limit")
    value = json.loads(raw)
    if value.get("ok") is not True:
        raise ValueError("Daemon refused the operation; private details omitted")
    return value


def arm(config):
    deadline = time.monotonic() + 10
    while True:
        try:
            rpc(config, {"cmd": "control", "op": {"op": "start"}})
            print("Miner armed; native safety gates remain authoritative.", flush=True)
            return
        except (OSError, ValueError):
            if time.monotonic() >= deadline:
                raise RuntimeError("Daemon could not be armed safely") from None
            time.sleep(0.1)


def sanitize_status(value):
    result = {key: value[key] for key in (
        "state", "running", "paused", "pause_reason", "hashrate_tmacs",
        "hashrate_tmacs_60s", "credited_macs_total", "shares")}
    worker = value["worker"]
    result["worker"] = {key: worker.get(key) for key in (
        "pid", "state", "failures_10min", "next_retry_s", "simulated", "launch")}
    result["worker"]["last_fault_present"] = bool(worker.get("last_fault"))
    coexist = value["coexist"]
    result["coexist"] = {key: coexist.get(key) for key in (
        "mode", "gate", "idle_for_s", "idle_needed_s", "llm_running", "llm_waiting")}
    memory = coexist.get("memory") or {}
    result["coexist"]["memory"] = {key: memory.get(key) for key in (
        "state", "available_gib", "psi_some_avg10")}
    return result


def public_status(config):
    return sanitize_status(rpc(config, {"cmd": "status"})["status"])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("launch", "check", "arm", "status"))
    parser.add_argument("--config")
    args = parser.parse_args()
    config = load(args.config)
    if config["backend"] != "spark":
        raise ValueError("Wrong backend for Spark runtime")
    binary = str(path_of(config, "binary"))
    if args.operation == "check":
        result = subprocess.run([binary, "config", "check"], env=environment(config),
                                capture_output=True)
        if result.returncode:
            raise ValueError("Native miner configuration check failed")
        print("Native miner configuration is valid.")
    elif args.operation == "launch":
        state = Path(config["root"]) / "state/spark-pearl-miner/state.json"
        if state.exists():
            value = json.loads(state.read_text())
            value["mining_wanted"] = False
            write_private(state, json.dumps(value))
        os.chdir(config["root"])
        os.execve(binary, [binary, "daemon"], environment(config))
    elif args.operation == "arm":
        arm(config)
    else:
        print(json.dumps(public_status(config)))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        raise SystemExit(f"Spark runtime failed ({type(error).__name__}); private details omitted")
