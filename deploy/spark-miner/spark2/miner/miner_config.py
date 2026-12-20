#!/usr/bin/env python3
"""Owner-private configuration and file handling; no shell evaluation."""

import json
import math
import os
from pathlib import Path
import stat
from urllib.parse import urlsplit


def private_text(path):
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise ValueError("Private file is missing, inaccessible, or symlinked") from None
    with os.fdopen(descriptor) as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077
                or (os.geteuid() != 0 and info.st_uid != os.geteuid())):
            raise ValueError("Private file must be a regular owner-private file")
        if info.st_size > 1024 * 1024:
            raise ValueError("Private file exceeds the size limit")
        return stream.read()


def read_secret(path):
    value = private_text(path).strip()
    if not value or any(character in value for character in "\r\n\0"):
        raise ValueError("Secret file must contain one nonempty line")
    return value


def write_private(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f".tmp-{os.getpid()}")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(descriptor, "w") as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def path_of(config, key, default=None):
    value = config.get(key, default)
    if not isinstance(value, str) or not value or any(c in value for c in "\r\n\0"):
        raise ValueError(f"Invalid path field: {key}")
    path = Path(value)
    return path if path.is_absolute() else Path(config["root"]) / path


def checked_url(value, *, loopback=False, schemes=("http", "https")):
    try:
        parsed = urlsplit(value)
        port = parsed.port
        valid = (parsed.scheme in schemes and parsed.hostname
                 and not parsed.username and not parsed.password
                 and not parsed.query and not parsed.fragment
                 and not any(c in value for c in "\r\n\0"))
        if loopback:
            valid = valid and port and parsed.hostname in ("127.0.0.1", "localhost", "::1")
        if not valid:
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError("Invalid URL configuration; private value omitted") from None
    return value


def validate(config):
    if not isinstance(config, dict) or config.get("schema_version") != 1:
        raise ValueError("Unsupported private configuration schema")
    if config.get("backend") not in ("spark", "peak"):
        raise ValueError("Unsupported miner backend")
    for key in ("root", "user", "binary"):
        if not isinstance(config.get(key), str) or not config[key]:
            raise ValueError(f"Missing configuration field: {key}")
    if not Path(config["root"]).is_absolute():
        raise ValueError("Configuration root must be absolute")
    for key, value in config.items():
        if isinstance(value, str) and any(c in value for c in "\r\n\0"):
            raise ValueError(f"Invalid configuration field: {key}")
    for key in ("poll_s", "idle_s", "stall_s", "restart_wait_s"):
        if key in config and (type(config[key]) not in (int, float)
                              or not math.isfinite(config[key]) or config[key] <= 0):
            raise ValueError(f"Invalid positive timing field: {key}")
    for key in ("guard_port", "status_interval"):
        if key in config and (type(config[key]) is not int
                              or not 1 <= config[key] <= 65535):
            raise ValueError(f"Invalid integer field: {key}")
    if config.get("telemetry_policy", "fail-closed") not in ("fail-open", "fail-closed"):
        raise ValueError("Unsupported telemetry policy")
    if not config.get("health_url"):
        raise ValueError("Missing inference health URL")
    checked_url(config["health_url"])
    if config["backend"] == "peak":
        checked_url(config["api_url"], loopback=True)
        checked_url(config["pool_url"], loopback=True, schemes=("stratum+tcp",))
        if ("inference_refused_is_idle" in config
                and type(config["inference_refused_is_idle"]) is not bool):
            raise ValueError("Offline inference policy must be boolean")
    return config


def load(path=None):
    selected = Path(path or os.environ.get(
        "PEARL_CONFIG_FILE", Path(__file__).with_name("miner.json")))
    try:
        config = json.loads(private_text(selected))
    except json.JSONDecodeError:
        raise ValueError("Private configuration is not valid JSON") from None
    validate(config)
    config["_config_file"] = str(selected.absolute())
    return config
