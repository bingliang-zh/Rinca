#!/usr/bin/env python3
"""LAN-only, token-authenticated ComfyUI operations agent.

The API is deliberately modeled: status, plugin inventory, constrained
registry-backed plugin actions, and model-store operations. It does not expose
shell, Docker, arbitrary filesystem, or arbitrary URL primitives.
"""

from __future__ import annotations

import hmac
import json
import os
from queue import Queue
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import uuid
import urllib.request
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

try:
    from huggingface_hub import hf_hub_download
    from huggingface_hub.file_download import get_hf_file_metadata
    from tqdm.auto import tqdm as _HfTqdm
except Exception:  # noqa: BLE001 - the generic downloader remains available
    hf_hub_download = None
    get_hf_file_metadata = None
    _HfTqdm = None

API_VERSION = "v1"


def env_value(name: str, default: str, legacy: str | None = None) -> str:
    value = os.environ.get(name)
    if value is not None and value != "":
        return value
    if legacy:
        value = os.environ.get(legacy)
        if value is not None and value != "":
            return value
    return default


BIND = env_value("COMFYUI_OPS_BIND", "127.0.0.1", "H3_OPS_BIND")
PORT = int(env_value("COMFYUI_OPS_PORT", "8190", "H3_OPS_PORT"))
TOKEN = env_value("COMFYUI_OPS_TOKEN", "", "H3_OPS_TOKEN")
COMFY_URL = env_value("COMFYUI_BASE_URL", "http://127.0.0.1:8188", "H3_COMFYUI_BASE_URL").rstrip("/")
CONTAINER = env_value("COMFYUI_CONTAINER_NAME", "comfyui", "H3_CONTAINER_NAME")
WORKER_IMAGE = env_value("COMFYUI_WORKER_IMAGE", "local/comfyui:latest", "H3_WORKER_IMAGE")
INSTALLER_NETWORK = env_value("COMFYUI_INSTALLER_NETWORK", "bridge", "H3_INSTALLER_NETWORK")
COMPOSE_FILE = Path(env_value("COMFYUI_COMPOSE_FILE", "/home/bl/Services/comfyui/docker-compose.yml", "H3_COMPOSE_FILE"))
COMPOSE_SERVICE = env_value("COMFYUI_COMPOSE_SERVICE", "comfyui", "H3_COMPOSE_SERVICE")
CUSTOM_NODES = Path(env_value("COMFYUI_CUSTOM_NODES_DIR", "/home/bl/Services/comfyui/data/custom_nodes", "H3_CUSTOM_NODES_DIR"))
DEPENDENCY_OVERLAY = Path(env_value("COMFYUI_DEPENDENCY_OVERLAY_DIR", "/home/bl/Services/comfyui/data/python-overlay", "H3_DEPENDENCY_OVERLAY_DIR"))
BACKUPS = Path(env_value("COMFYUI_PLUGIN_BACKUP_DIR", "/home/bl/Services/comfyui/data/plugin-backups", "H3_PLUGIN_BACKUP_DIR"))
REGISTRY_FILE = Path(env_value("COMFYUI_PLUGIN_REGISTRY", str(Path(__file__).with_name("registry.json")), "H3_PLUGIN_REGISTRY"))
LOCK_FILE = Path(env_value("COMFYUI_MAINTENANCE_LOCK", "/home/bl/Services/comfyui/data/comfyui-maintenance.lock", "H3_MAINTENANCE_LOCK"))
STAGING_DIR = Path(env_value("COMFYUI_PLUGIN_STAGING_DIR", "/home/bl/Services/comfyui/data/plugin-staging", "H3_PLUGIN_STAGING_DIR"))
MODELS = Path(os.environ.get("COMFYUI_MODELS_DIR", "/home/bl/comfyui-models"))
MODEL_DOWNLOAD_MAX_BYTES = int(os.environ.get("COMFYUI_MODEL_DOWNLOAD_MAX_BYTES", str(256 * 1024**3)))
MODEL_DOWNLOAD_HOSTS = {
    host.strip().lower()
    for host in os.environ.get(
        "COMFYUI_MODEL_DOWNLOAD_HOSTS",
        "huggingface.co,*.huggingface.co,hf.co,*.hf.co,civitai.com,*.civitai.com,"
        "github.com,*.github.com,raw.githubusercontent.com",
    ).split(",")
    if host.strip()
}
ACTION_LOCK = threading.Lock()
DOWNLOADS_LOCK = threading.Lock()
MODEL_DOWNLOADS: dict[str, dict[str, Any]] = {}
MODEL_DOWNLOAD_CANCEL_EVENTS: dict[str, threading.Event] = {}
DOWNLOAD_RETENTION_SECONDS = 6 * 60 * 60
DOWNLOAD_CONTEXT = threading.local()
try:
    MODEL_DOWNLOAD_CONCURRENCY = max(1, min(5, int(os.environ.get("COMFYUI_MODEL_DOWNLOAD_CONCURRENCY", "5"))))
except ValueError:
    MODEL_DOWNLOAD_CONCURRENCY = 5
MODEL_DOWNLOAD_QUEUE: Queue[tuple[str, dict[str, Any]]] = Queue()
MODEL_DOWNLOAD_TARGETS: dict[str, str] = {}


class DownloadCancelled(Exception):
    """Raised inside a downloader when an operator cancels the transfer."""


def run(command: list[str], timeout: int = 20, check: bool = True) -> str:
    result = subprocess.run(command, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, check=False)
    output = result.stdout[-16000:]
    if check and result.returncode != 0:
        raise RuntimeError(f"command failed ({result.returncode}): {output[-2000:]}")
    return output


def url_json(path: str, timeout: int = 5) -> Any:
    with urllib.request.urlopen(f"{COMFY_URL}{path}", timeout=timeout) as response:
        return json.loads(response.read(4 * 1024 * 1024).decode("utf-8"))


def safe_json(command: list[str], timeout: int = 10) -> Any:
    try:
        return json.loads(run(command, timeout=timeout))
    except Exception as error:  # noqa: BLE001 - status must stay partially available
        return {"error": str(error)}


def safe_error(error: Exception) -> str:
    message = str(error)[-1000:]
    if TOKEN:
        message = message.replace(TOKEN, "[redacted]")
    return re.sub(r"(https?://)[^/@\s]+@", r"\1[redacted]@", message)


def host_status() -> dict[str, Any]:
    mem: dict[str, int] = {}
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            key, value = line.split(":", 1)
            mem[key] = int(value.strip().split()[0])
    except Exception:
        pass
    disk = shutil.disk_usage(CUSTOM_NODES.parent if CUSTOM_NODES.parent.exists() else Path("/"))
    try:
        load = [float(value) for value in Path("/proc/loadavg").read_text().split()[:3]]
    except Exception:
        load = []
    try:
        uptime = float(Path("/proc/uptime").read_text().split()[0])
    except Exception:
        uptime = 0
    return {
        "loadAverage": load,
        "memoryTotalMiB": round(mem.get("MemTotal", 0) / 1024, 1),
        "memoryAvailableMiB": round(mem.get("MemAvailable", 0) / 1024, 1),
        "diskTotalGiB": round(disk.total / 1024**3, 1),
        "diskUsedGiB": round(disk.used / 1024**3, 1),
        "uptimeSeconds": uptime,
    }


def container_status() -> dict[str, Any]:
    inspect = safe_json(["docker", "inspect", CONTAINER])
    details = inspect[0] if isinstance(inspect, list) and inspect else {}
    stats = safe_json(["docker", "stats", "--no-stream", "--format", "{{json .}}", CONTAINER])
    return {
        "name": CONTAINER,
        "state": details.get("State", {}),
        "restartCount": details.get("RestartCount"),
        "stats": stats,
    }


def parse_float(value: str) -> float | None:
    try:
        return float(value.strip())
    except (TypeError, ValueError):
        return None


def gpu_status() -> dict[str, Any]:
    fields = [
        "index", "name", "uuid", "utilization.gpu", "memory.total", "memory.used",
        "memory.free", "temperature.gpu", "power.draw", "power.limit", "clocks.sm",
        "fan.speed", "pstate",
    ]
    devices: list[dict[str, Any]] = []
    try:
        output = run(["nvidia-smi", f"--query-gpu={','.join(fields)}", "--format=csv,noheader,nounits"])
        for line in output.splitlines():
            values = [item.strip() for item in line.split(",")]
            if len(values) != len(fields):
                continue
            devices.append({
                "index": int(values[0]), "name": values[1], "uuid": values[2],
                "utilizationGpuPercent": parse_float(values[3]),
                "memoryTotalMiB": parse_float(values[4]), "memoryUsedMiB": parse_float(values[5]),
                "memoryFreeMiB": parse_float(values[6]), "temperatureC": parse_float(values[7]),
                "powerDrawWatts": parse_float(values[8]), "powerLimitWatts": parse_float(values[9]),
                "smClockMHz": parse_float(values[10]), "fanPercent": parse_float(values[11]),
                "performanceState": values[12],
            })
    except Exception as error:
        return {"devices": [], "error": str(error), "processes": {}}

    processes: list[dict[str, Any]] = []
    try:
        output = run(["nvidia-smi", "--query-compute-apps=pid,process_name,used_gpu_memory,gpu_uuid", "--format=csv,noheader,nounits"])
        for line in output.splitlines():
            values = [item.strip() for item in line.split(",")]
            if len(values) == 4:
                processes.append({"pid": int(values[0]), "name": values[1], "memoryMiB": parse_float(values[2]) or 0, "gpuUuid": values[3]})
    except Exception:
        pass
    try:
        comfyui_pids = {int(value) for value in run(["docker", "top", CONTAINER, "-eo", "pid"], check=False).splitlines()[1:] if value.strip().isdigit()}
    except Exception:
        comfyui_pids = set()
    comfyui_memory = sum(item["memoryMiB"] for item in processes if item["pid"] in comfyui_pids)
    other_memory = sum(item["memoryMiB"] for item in processes if item["pid"] not in comfyui_pids)
    return {"devices": devices, "processes": {"all": processes, "comfyuiPids": sorted(comfyui_pids), "comfyuiMemoryMiB": comfyui_memory, "otherMemoryMiB": other_memory}}


def status() -> dict[str, Any]:
    comfy: dict[str, Any] = {}
    for name, path in (("systemStats", "/system_stats"), ("queue", "/queue"), ("features", "/features")):
        try:
            comfy[name] = url_json(path)
        except Exception as error:
            comfy[name] = {"error": str(error)}
    return {
        "version": API_VERSION,
        "sampledAt": int(time.time() * 1000),
        "maintenance": LOCK_FILE.exists(),
        "comfyui": comfy,
        "container": container_status(),
        "host": host_status(),
        "gpu": gpu_status(),
    }


def registry() -> dict[str, dict[str, Any]]:
    data = json.loads(REGISTRY_FILE.read_text()) if REGISTRY_FILE.exists() else {"plugins": []}
    return {str(item["id"]): item for item in data.get("plugins", []) if isinstance(item, dict) and item.get("id") and item.get("repo")}


def safe_plugin_path(package_id: str) -> Path:
    if not package_id or any(character not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-" for character in package_id):
        raise ValueError("invalid packageId")
    root = CUSTOM_NODES.resolve()
    target = (root / package_id).resolve()
    if target.parent != root:
        raise ValueError("invalid packageId")
    return target


def _host_allowed(hostname: str) -> bool:
    host = hostname.lower().rstrip(".")
    for allowed in MODEL_DOWNLOAD_HOSTS:
        if allowed.startswith("*.") and host.endswith(allowed[1:]):
            return True
        if host == allowed:
            return True
    return False


def _has_control_character(value: str) -> bool:
    return any(ord(character) < 32 or ord(character) == 127 for character in value)


def _safe_model_category(category: str) -> Path:
    """Return a model category directory without allowing path traversal.

    ComfyUI can add model categories through custom nodes, so categories are
    intentionally not kept in a static allowlist. A category is one directory
    name below the model root; the resolved path and existing symlink are still
    checked before it is used.
    """
    if (
        not category
        or len(category) > 128
        or category in {".", ".."}
        or "/" in category
        or "\\" in category
        or _has_control_character(category)
    ):
        raise ValueError("invalid model category")
    model_root = MODELS.resolve()
    category_path = MODELS / category
    if category_path.is_symlink():
        raise ValueError("symlinked model categories are not allowed")
    category_root = category_path.resolve()
    if category_root.parent != model_root:
        raise ValueError("model category escapes the model store")
    if category_root.exists() and not category_root.is_dir():
        raise ValueError("model category is not a directory")
    return category_root


def safe_model_path(category: str, filename: str) -> Path:
    root = _safe_model_category(category)
    if (
        not filename
        or len(filename) > 4096
        or filename.startswith(("/", "\\"))
        or "\\" in filename
        or "\x00" in filename
        or _has_control_character(filename)
        or Path(filename).is_absolute()
    ):
        raise ValueError("invalid model filename")
    parts = filename.split("/")
    if any(not part or part in {".", ".."} for part in parts):
        raise ValueError("invalid model filename")

    # Check every existing component before resolving it. This rejects both a
    # symlinked file and a symlinked subdirectory, including links that point
    # back inside the model root.
    unresolved = root
    for part in parts:
        unresolved /= part
        if unresolved.is_symlink():
            raise ValueError("symlinked model files are not allowed")
    candidate = unresolved.resolve()
    if candidate != root and root not in candidate.parents:
        raise ValueError("model filename escapes the model category")
    return candidate


def model_inventory() -> list[dict[str, Any]]:
    MODELS.mkdir(parents=True, exist_ok=True)
    model_root = MODELS.resolve()
    rows: list[dict[str, Any]] = []
    for category_root in sorted(model_root.iterdir(), key=lambda path: path.name):
        if (
            category_root.is_symlink()
            or not category_root.is_dir()
            or category_root.name.startswith(".")
        ):
            continue
        category = category_root.name
        for path in sorted(category_root.rglob("*")):
            relative_path = path.relative_to(category_root)
            if (
                not path.is_file()
                or path.is_symlink()
                or any(part.startswith(".") for part in relative_path.parts)
            ):
                continue
            relative = relative_path.as_posix()
            try:
                managed_path = safe_model_path(category, relative)
            except ValueError:
                continue
            if managed_path != path.resolve():
                continue
            stat = path.stat()
            rows.append({
                "category": category,
                "filename": relative,
                "sizeBytes": stat.st_size,
                "modifiedAt": int(stat.st_mtime * 1000),
            })
            if len(rows) >= 10_000:
                return rows
    return rows


class _SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request:
        target = urllib.parse.urlparse(newurl)
        if target.scheme != "https" or not target.hostname or not _host_allowed(target.hostname):
            raise ValueError("model download redirect host is not allowed")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def normalize_model_download_url(url: str) -> str:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    if host in {"huggingface.co", "www.huggingface.co"}:
        path = parsed.path.replace("/blob/", "/resolve/", 1)
        if path != parsed.path:
            return urllib.parse.urlunparse(parsed._replace(path=path))
    return url


def _huggingface_file_parts(url: str) -> tuple[str, str, str] | None:
    parsed = urllib.parse.urlparse(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    if host not in {"huggingface.co", "www.huggingface.co", "hf.co", "www.hf.co"}:
        return None
    parts = [urllib.parse.unquote(part) for part in parsed.path.split("/") if part]
    if len(parts) < 5 or parts[2] not in {"resolve", "blob"}:
        return None
    repo_id = "/".join(parts[:2])
    revision = parts[3]
    filename = "/".join(parts[4:])
    return repo_id, revision, filename


def _looks_like_web_page(chunk: bytes) -> bool:
    sample = chunk[:4096].lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    return (
        sample.startswith(b"<!doctype html")
        or sample.startswith(b"<html")
        or sample.startswith(b"<?xml")
        or sample.startswith(b"version https://git-lfs.github.com/spec/v1")
    )


def _cleanup_downloads_locked() -> None:
    cutoff = int(time.time() * 1000) - DOWNLOAD_RETENTION_SECONDS * 1000
    expired = [
        job_id for job_id, state in MODEL_DOWNLOADS.items()
        if state.get("status") not in {"queued", "running", "cancelling"}
        and int(state.get("updatedAt", 0)) < cutoff
    ]
    for job_id in expired:
        state = MODEL_DOWNLOADS.pop(job_id, None)
        MODEL_DOWNLOAD_CANCEL_EVENTS.pop(job_id, None)
        if state:
            target_key = f"{state.get('category', '')}\0{state.get('filename', '')}"
            if MODEL_DOWNLOAD_TARGETS.get(target_key) == job_id:
                MODEL_DOWNLOAD_TARGETS.pop(target_key, None)
    if len(MODEL_DOWNLOADS) <= 100:
        return
    ordered = sorted(
        (
            item for item in MODEL_DOWNLOADS.items()
            if item[1].get("status") not in {"queued", "running", "cancelling"}
        ),
        key=lambda item: int(item[1].get("updatedAt", 0)),
    )
    for job_id, _state in ordered[:max(0, len(MODEL_DOWNLOADS) - 100)]:
        state = MODEL_DOWNLOADS.pop(job_id, None)
        MODEL_DOWNLOAD_CANCEL_EVENTS.pop(job_id, None)
        if state:
            target_key = f"{state.get('category', '')}\0{state.get('filename', '')}"
            if MODEL_DOWNLOAD_TARGETS.get(target_key) == job_id:
                MODEL_DOWNLOAD_TARGETS.pop(target_key, None)


def _set_download_state(job_id: str, **updates: Any) -> dict[str, Any]:
    with DOWNLOADS_LOCK:
        state = MODEL_DOWNLOADS.get(job_id)
        if state is None:
            return {}
        state.update(updates)
        state["updatedAt"] = int(time.time() * 1000)
        _cleanup_downloads_locked()
        return dict(state)


def _public_download_state(state: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in state.items() if key != "actorId"}


def _download_cancel_requested(job_id: str) -> bool:
    with DOWNLOADS_LOCK:
        event = MODEL_DOWNLOAD_CANCEL_EVENTS.get(job_id)
        state = MODEL_DOWNLOADS.get(job_id)
        return bool(event and event.is_set()) or bool(state and state.get("status") == "cancelling")


def _raise_if_download_cancelled(job_id: str | None) -> None:
    if job_id and _download_cancel_requested(job_id):
        raise DownloadCancelled("model download cancelled")


def model_download_status(job_id: str, actor_id: str | None = None) -> dict[str, Any]:
    with DOWNLOADS_LOCK:
        _cleanup_downloads_locked()
        state = MODEL_DOWNLOADS.get(job_id)
        if state is None or (actor_id is not None and state.get("actorId") != actor_id):
            raise ValueError("model download job does not exist")
        return _public_download_state(state)


def model_downloads_status(
    actor_id: str | None = None,
    viewer_id: str | None = None,
) -> list[dict[str, Any]]:
    with DOWNLOADS_LOCK:
        _cleanup_downloads_locked()
        return [
            {
                **_public_download_state(state),
                **(
                    {"canCancel": state.get("actorId") == viewer_id}
                    if viewer_id is not None
                    else {}
                ),
            }
            for state in sorted(
                (
                    state for state in MODEL_DOWNLOADS.values()
                    if actor_id is None or state.get("actorId") == actor_id
                ),
                key=lambda item: int(item.get("startedAt", 0)),
                reverse=True,
            )
        ]


def cancel_model_download(job_id: str, actor_id: str | None = None) -> dict[str, Any]:
    with DOWNLOADS_LOCK:
        _cleanup_downloads_locked()
        state = MODEL_DOWNLOADS.get(job_id)
        if state is None or (actor_id is not None and state.get("actorId") != actor_id):
            raise ValueError("model download job does not exist")
        if state.get("status") not in {"queued", "running", "cancelling"}:
            raise ValueError("model download is no longer active")
        event = MODEL_DOWNLOAD_CANCEL_EVENTS.setdefault(job_id, threading.Event())
        event.set()
        state["status"] = "cancelling"
        state["updatedAt"] = int(time.time() * 1000)
        return _public_download_state(dict(state))


def _progress_tqdm_class() -> Any:
    if _HfTqdm is None:
        return None

    class ProgressTqdm(_HfTqdm):
        def update(self, n: int = 1) -> bool:
            _raise_if_download_cancelled(getattr(DOWNLOAD_CONTEXT, "job_id", None))
            result = super().update(n)
            job_id = getattr(DOWNLOAD_CONTEXT, "job_id", None)
            if job_id:
                _set_download_state(
                    job_id,
                    status="running",
                    downloadedBytes=int(self.n),
                    totalBytes=int(self.total) if self.total is not None else None,
                )
            return result

    return ProgressTqdm


def _huggingface_progress_roots(staging: Path) -> list[Path]:
    roots = [staging]
    configured_xet_cache = os.environ.get("HF_XET_CACHE")
    if configured_xet_cache:
        roots.append(Path(configured_xet_cache))
    else:
        roots.append(Path.home() / ".cache" / "huggingface" / "xet")
    return list(dict.fromkeys(root.resolve() for root in roots if root.exists()))


def _huggingface_progress_snapshot(staging: Path, started_at: float) -> dict[Path, int]:
    snapshot: dict[Path, int] = {}
    for index, root in enumerate(_huggingface_progress_roots(staging)):
        try:
            for path in root.rglob("*"):
                if not path.is_file() or path.is_symlink():
                    continue
                # The local downloader writes marker files with these names.
                # Xet's chunk cache uses opaque names, so for that cache only
                # count files created/updated by this transfer.
                if index == 0 and not (
                    path.name.endswith(".incomplete")
                    or ".incomplete." in path.name
                    or path.name.endswith(".part")
                ):
                    continue
                stat = path.stat()
                if index > 0 and stat.st_mtime < started_at - 2:
                    continue
                snapshot[path] = stat.st_size
        except OSError:
            continue
    return snapshot


def _monitor_huggingface_progress(
    job_id: str,
    staging: Path,
    stop: threading.Event,
    total_bytes: int | None = None,
) -> None:
    started_at = time.time()
    baseline = _huggingface_progress_snapshot(staging, started_at)
    last_bytes = sum(baseline.values())
    _set_download_state(job_id, status="running", downloadedBytes=last_bytes)
    while not stop.wait(0.5):
        current = _huggingface_progress_snapshot(staging, started_at)
        downloaded = sum(
            max(size, baseline.get(path, 0))
            for path, size in current.items()
        )
        # Files can disappear when Xet commits a chunk. Never make a visible
        # progress bar move backwards, and honor metadata when available so
        # several Xet chunks cannot over-count the model.
        downloaded = max(last_bytes, downloaded)
        if total_bytes is not None:
            downloaded = min(downloaded, total_bytes)
        if downloaded != last_bytes:
            _set_download_state(job_id, status="running", downloadedBytes=downloaded)
            last_bytes = downloaded


def _download_huggingface(
    target: Path,
    url: str,
    job_id: str | None,
) -> int:
    if hf_hub_download is None:
        raise ValueError("Hugging Face downloader is unavailable on the operations agent")
    parts = _huggingface_file_parts(url)
    if parts is None:
        raise ValueError("Hugging Face model URL must point to a resolve/blob file")
    repo_id, revision, filename = parts
    staging = Path(tempfile.mkdtemp(prefix=".hf-model-download-", dir=MODELS))
    progress_stop = threading.Event()
    progress_monitor: threading.Thread | None = None
    expected_size: int | None = None
    try:
        if job_id:
            _set_download_state(job_id, status="running", phase="huggingface")
            DOWNLOAD_CONTEXT.job_id = job_id
            if get_hf_file_metadata is not None:
                try:
                    metadata = get_hf_file_metadata(
                        url,
                        token=os.environ.get("HF_TOKEN") or None,
                        timeout=30,
                    )
                    expected_size = int(metadata.size) if metadata.size is not None else None
                    _set_download_state(job_id, totalBytes=expected_size)
                except Exception:
                    # The downloader will provide the size when the CDN responds.
                    pass
            progress_monitor = threading.Thread(
                target=_monitor_huggingface_progress,
                args=(job_id, staging, progress_stop, expected_size),
                daemon=True,
            )
            progress_monitor.start()
        downloaded = hf_hub_download(
            repo_id=repo_id,
            filename=filename,
            revision=revision,
            cache_dir=staging / "cache",
            local_dir=staging / "files",
            token=os.environ.get("HF_TOKEN") or None,
            tqdm_class=_progress_tqdm_class(),
        )
        _raise_if_download_cancelled(job_id)
        downloaded_path = Path(downloaded).resolve()
        staging_root = staging.resolve()
        if downloaded_path != staging_root and staging_root not in downloaded_path.parents:
            raise ValueError("Hugging Face downloader returned an unexpected path")
        size = downloaded_path.stat().st_size
        if size > MODEL_DOWNLOAD_MAX_BYTES:
            raise ValueError("model download exceeds the configured size limit")
        partial = target.with_name(f".{target.name}.part")
        shutil.move(str(downloaded_path), str(partial))
        with partial.open("rb") as input_file:
            prefix = input_file.read(4096)
        if _looks_like_web_page(prefix):
            raise ValueError("model download returned HTML instead of a model file")
        partial.rename(target)
        if job_id:
            _set_download_state(job_id, downloadedBytes=size, totalBytes=size)
        return size
    finally:
        progress_stop.set()
        if progress_monitor:
            progress_monitor.join(timeout=2)
        if job_id:
            DOWNLOAD_CONTEXT.job_id = None
        shutil.rmtree(staging, ignore_errors=True)


def _download_generic(
    target: Path,
    url: str,
    job_id: str | None,
) -> int:
    opener = urllib.request.build_opener(_SafeRedirectHandler)
    request = urllib.request.Request(url, headers={"User-Agent": "ComfyUIOps/1", "Accept": "application/octet-stream"})
    total = 0
    partial = target.with_name(f".{target.name}.part")
    try:
        with opener.open(request, timeout=30) as response, partial.open("wb") as output:
            content_type = str(response.headers.get("Content-Type", "")).lower()
            if "text/html" in content_type or "application/xhtml+xml" in content_type:
                raise ValueError("model download returned HTML instead of a model file")
            content_length = response.headers.get("Content-Length")
            expected = int(content_length) if content_length else None
            if expected and expected > MODEL_DOWNLOAD_MAX_BYTES:
                raise ValueError("model download exceeds the configured size limit")
            if job_id:
                _set_download_state(job_id, status="running", phase="streaming", totalBytes=expected)
            first_chunk = True
            while True:
                _raise_if_download_cancelled(job_id)
                chunk = response.read(1024 * 1024)
                if not chunk:
                    break
                if first_chunk and _looks_like_web_page(chunk):
                    raise ValueError("model download returned HTML instead of a model file")
                first_chunk = False
                total += len(chunk)
                if total > MODEL_DOWNLOAD_MAX_BYTES:
                    raise ValueError("model download exceeds the configured size limit")
                output.write(chunk)
                if job_id:
                    _set_download_state(job_id, downloadedBytes=total, totalBytes=expected)
            if expected is not None and total != expected:
                raise ValueError("model download ended before the expected size")
            output.flush()
            os.fsync(output.fileno())
        partial.rename(target)
    except Exception:
        partial.unlink(missing_ok=True)
        raise
    return total


def download_model(body: dict[str, Any], job_id: str | None = None) -> dict[str, Any]:
    category = str(body.get("category", ""))
    filename = str(body.get("filename", ""))
    url = normalize_model_download_url(str(body.get("url", "")))
    target = safe_model_path(category, filename)
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname or not _host_allowed(parsed.hostname):
        raise ValueError("model download URL must use an approved HTTPS host")
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        raise ValueError("model file already exists")
    partial = target.with_name(f".{target.name}.part")
    partial.unlink(missing_ok=True)
    total = (
        _download_huggingface(target, url, job_id)
        if _huggingface_file_parts(url) is not None
        else _download_generic(target, url, job_id)
    )
    return {
        "ok": True,
        "category": category,
        "filename": filename,
        "sizeBytes": total,
    }


def _run_model_download(job_id: str, body: dict[str, Any]) -> None:
    target_key = f"{body.get('category', '')}\0{body.get('filename', '')}"
    try:
        _raise_if_download_cancelled(job_id)
        _set_download_state(job_id, status="running", startedAt=int(time.time() * 1000))
        result = download_model(body, job_id)
        _raise_if_download_cancelled(job_id)
        _set_download_state(job_id, status="completed", result=result, completedAt=int(time.time() * 1000))
    except DownloadCancelled as error:
        target = None
        try:
            target = safe_model_path(str(body.get("category", "")), str(body.get("filename", "")))
        except ValueError:
            pass
        if target is not None:
            target.with_name(f".{target.name}.part").unlink(missing_ok=True)
        _set_download_state(job_id, status="cancelled", error=str(error), completedAt=int(time.time() * 1000))
    except Exception as error:  # noqa: BLE001 - the status endpoint returns a safe message
        _set_download_state(job_id, status="failed", error=safe_error(error), completedAt=int(time.time() * 1000))
    finally:
        with DOWNLOADS_LOCK:
            if MODEL_DOWNLOAD_TARGETS.get(target_key) == job_id:
                MODEL_DOWNLOAD_TARGETS.pop(target_key, None)
            MODEL_DOWNLOAD_CANCEL_EVENTS.pop(job_id, None)


def _model_download_worker() -> None:
    while True:
        job_id, body = MODEL_DOWNLOAD_QUEUE.get()
        try:
            _run_model_download(job_id, body)
        finally:
            MODEL_DOWNLOAD_QUEUE.task_done()


for _worker_index in range(MODEL_DOWNLOAD_CONCURRENCY):
    threading.Thread(target=_model_download_worker, name=f"comfyui-model-download-{_worker_index}", daemon=True).start()


def start_model_download(body: dict[str, Any]) -> dict[str, Any]:
    category = str(body.get("category", ""))
    filename = str(body.get("filename", ""))
    url = normalize_model_download_url(str(body.get("url", "")))
    target = safe_model_path(category, filename)
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https" or not parsed.hostname or not _host_allowed(parsed.hostname):
        raise ValueError("model download URL must use an approved HTTPS host")
    if target.exists():
        raise ValueError("model file already exists")
    job_id = uuid.uuid4().hex
    now = int(time.time() * 1000)
    state = {
        "jobId": job_id,
        "status": "queued",
        "category": category,
        "filename": filename,
        "actorId": str(body.get("actorId", "")) or None,
        "downloadedBytes": 0,
        "totalBytes": None,
        "startedAt": now,
        "updatedAt": now,
        "completedAt": None,
        "error": None,
    }
    with DOWNLOADS_LOCK:
        _cleanup_downloads_locked()
        target_key = f"{category}\0{filename}"
        if target_key in MODEL_DOWNLOAD_TARGETS:
            raise RuntimeError("model file download is already running")
        MODEL_DOWNLOADS[job_id] = state
        MODEL_DOWNLOAD_CANCEL_EVENTS[job_id] = threading.Event()
        MODEL_DOWNLOAD_TARGETS[target_key] = job_id
    MODEL_DOWNLOAD_QUEUE.put((job_id, {**body, "url": url}))
    return _public_download_state(state)


def _forget_completed_downloads(category: str, filename: str) -> bool:
    target_key = f"{category}\0{filename}"
    removed = False
    with DOWNLOADS_LOCK:
        for job_id, state in list(MODEL_DOWNLOADS.items()):
            if (
                state.get("status") == "completed"
                and f"{state.get('category', '')}\0{state.get('filename', '')}" == target_key
            ):
                MODEL_DOWNLOADS.pop(job_id, None)
                removed = True
                if MODEL_DOWNLOAD_TARGETS.get(target_key) == job_id:
                    MODEL_DOWNLOAD_TARGETS.pop(target_key, None)
    return removed


def delete_model(body: dict[str, Any]) -> dict[str, Any]:
    category = str(body.get("category", ""))
    filename = str(body.get("filename", ""))
    target = safe_model_path(category, filename)
    if not target.is_file() or target.is_symlink():
        # A lost response can leave the client showing a completed task after
        # the file was already removed. Make that retry idempotent when the
        # agent still has the matching completed task.
        if _forget_completed_downloads(category, filename):
            return {"ok": True, "category": category, "filename": filename}
        raise ValueError("model file does not exist")
    target.unlink()
    _forget_completed_downloads(category, filename)
    return {"ok": True, "category": category, "filename": filename}


def plugin_version(path: Path) -> str | None:
    if not path.exists():
        return None
    try:
        return run(["git", "-C", str(path), "rev-parse", "--short", "HEAD"], timeout=5).strip()
    except Exception:
        return None


def plugin_inventory() -> list[dict[str, Any]]:
    CUSTOM_NODES.mkdir(parents=True, exist_ok=True)
    rows: list[dict[str, Any]] = []
    for path in sorted(CUSTOM_NODES.iterdir()):
        if not path.is_dir() or path.name.startswith(".") or path.name == "__pycache__":
            continue
        disabled = path.name.endswith(".disabled")
        package_id = path.name.removesuffix(".disabled")
        rows.append({"id": package_id, "enabled": not disabled, "version": plugin_version(path), "managed": package_id in registry()})
    return rows


def snapshot(package_id: str, path: Path) -> Path | None:
    if not path.exists():
        return None
    BACKUPS.mkdir(parents=True, exist_ok=True)
    target = BACKUPS / f"{package_id}-{time.time_ns()}.tar.gz"
    with tarfile.open(target, "w:gz") as archive:
        archive.add(path, arcname=path.name)
    backups = sorted(BACKUPS.glob(f"{package_id}-*.tar.gz"), reverse=True)
    for old in backups[5:]:
        old.unlink(missing_ok=True)
    return target


def build_dependency_overlay(path: Path) -> Path | None:
    requirements = path / "requirements.txt"
    if not requirements.exists():
        return None
    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    overlay = Path(tempfile.mkdtemp(prefix="python-overlay-candidate-", dir=STAGING_DIR))
    try:
        if DEPENDENCY_OVERLAY.exists():
            shutil.copytree(DEPENDENCY_OVERLAY, overlay, dirs_exist_ok=True, symlinks=True)
        candidate = path.resolve()
        run([
            "docker", "run", "--rm",
            "--network", INSTALLER_NETWORK,
            "--user", "1000:1000",
            "--read-only",
            "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges:true",
            "--pids-limit", "512",
            "--tmpfs", "/tmp:rw,nosuid,nodev,size=2g,uid=1000,gid=1000",
            "--mount", f"type=bind,src={candidate},dst=/candidate,readonly",
            "--mount", f"type=bind,src={overlay.resolve()},dst=/opt/ComfyUI/python_overlay",
            "--workdir", "/candidate",
            "--entrypoint", "python3",
            WORKER_IMAGE,
            "-m", "pip", "install", "--disable-pip-version-check",
            "--no-input", "--target", "/opt/ComfyUI/python_overlay",
            "-r", "/candidate/requirements.txt",
        ], timeout=600)
        return overlay
    except Exception:
        shutil.rmtree(overlay, ignore_errors=True)
        raise


def restart_and_check() -> None:
    run(["docker", "compose", "-f", str(COMPOSE_FILE), "restart", COMPOSE_SERVICE], timeout=180)
    deadline = time.time() + 180
    while time.time() < deadline:
        try:
            value = url_json("/system_stats", timeout=3)
            if isinstance(value, dict):
                return
        except Exception:
            time.sleep(3)
    raise RuntimeError("ComfyUI did not become healthy after restart")


def restore_snapshot(path: Path, backup: Path) -> None:
    shutil.rmtree(path, ignore_errors=True)
    with tarfile.open(backup, "r:gz") as archive:
        archive.extractall(path.parent, filter="data")


def plugin_action(body: dict[str, Any]) -> dict[str, Any]:
    action = str(body.get("action", ""))
    package_id = str(body.get("packageId", ""))
    if action not in {"install", "update", "enable", "disable", "uninstall", "rollback"}:
        raise ValueError("unsupported action")
    entries = registry()
    target = safe_plugin_path(package_id)
    disabled_target = target.with_name(f"{target.name}.disabled")
    if not ACTION_LOCK.acquire(blocking=False):
        raise RuntimeError("another plugin action is already running")
    active_path = target
    backup: Path | None = None
    candidate_overlay: Path | None = None
    previous_overlay: Path | None = None
    mutation_started = False
    try:
        active_path = target if target.exists() else disabled_target
        previous_version = plugin_version(active_path)
        if action != "rollback":
            backup = snapshot(package_id, active_path)
        LOCK_FILE.parent.mkdir(parents=True, exist_ok=True)
        LOCK_FILE.write_text(json.dumps({"packageId": package_id, "action": action, "startedAt": int(time.time() * 1000)}))
        if action in {"install", "update"}:
            entry = entries.get(package_id)
            if not entry:
                raise ValueError("packageId is not present in the approved registry")
            STAGING_DIR.mkdir(parents=True, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="comfyui-plugin-", dir=STAGING_DIR) as temporary:
                checkout = Path(temporary) / package_id
                command = ["git", "clone", "--filter=blob:none", "--depth", "1"]
                ref = str(body.get("version") or entry.get("ref") or "").strip()
                if ref:
                    command.extend(["--branch", ref])
                command.extend([str(entry["repo"]), str(checkout)])
                run(command, timeout=300)
                candidate_overlay = build_dependency_overlay(checkout)
                mutation_started = True
                shutil.rmtree(target, ignore_errors=True)
                shutil.rmtree(disabled_target, ignore_errors=True)
                shutil.move(str(checkout), str(target))
                if candidate_overlay:
                    previous_overlay = DEPENDENCY_OVERLAY.with_name(f"{DEPENDENCY_OVERLAY.name}.previous-{time.time_ns()}")
                    if DEPENDENCY_OVERLAY.exists():
                        DEPENDENCY_OVERLAY.rename(previous_overlay)
                    candidate_overlay.rename(DEPENDENCY_OVERLAY)
                    candidate_overlay = None
        elif action == "enable":
            if not disabled_target.exists():
                raise ValueError("plugin is not disabled")
            mutation_started = True
            disabled_target.rename(target)
        elif action == "disable":
            if not target.exists():
                raise ValueError("plugin is not enabled")
            mutation_started = True
            target.rename(disabled_target)
        elif action == "uninstall":
            if not active_path.exists():
                raise ValueError("plugin is not installed")
            mutation_started = True
            shutil.rmtree(active_path)
        elif action == "rollback":
            candidates = sorted(BACKUPS.glob(f"{package_id}-*.tar.gz"), reverse=True)
            if not candidates:
                raise ValueError("no rollback snapshot exists")
            mutation_started = True
            restore_snapshot(active_path, candidates[0])
        restart_and_check()
        if previous_overlay:
            shutil.rmtree(previous_overlay, ignore_errors=True)
        return {
            "ok": True,
            "action": action,
            "packageId": package_id,
            "previousVersion": previous_version,
            "version": plugin_version(target),
            "restartRequired": True,
        }
    except Exception:
        if mutation_started:
            shutil.rmtree(target, ignore_errors=True)
            shutil.rmtree(disabled_target, ignore_errors=True)
        if previous_overlay:
            shutil.rmtree(DEPENDENCY_OVERLAY, ignore_errors=True)
            previous_overlay.rename(DEPENDENCY_OVERLAY)
        if mutation_started:
            try:
                if backup and backup.exists():
                    restore_snapshot(active_path, backup)
                restart_and_check()
            except Exception:
                pass
        raise
    finally:
        if candidate_overlay:
            shutil.rmtree(candidate_overlay, ignore_errors=True)
        LOCK_FILE.unlink(missing_ok=True)
        ACTION_LOCK.release()


class Handler(BaseHTTPRequestHandler):
    server_version = "ComfyUIOps/1"

    def log_message(self, fmt: str, *args: Any) -> None:
        print(f"[comfyui-ops] {self.address_string()} {fmt % args}", flush=True)

    def reply(self, status_code: int, body: Any) -> None:
        encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)

    def authorized(self) -> bool:
        supplied = self.headers.get("Authorization", "").removeprefix("Bearer ")
        return bool(TOKEN) and hmac.compare_digest(supplied, TOKEN)

    def dispatch(self) -> None:
        if not self.authorized():
            self.reply(401, {"error": "unauthorized"})
            return
        try:
            parsed = urllib.parse.urlsplit(self.path)
            if self.command == "GET" and self.path == "/v1/status":
                self.reply(200, status())
                return
            if self.command == "GET" and self.path == "/v1/plugins":
                self.reply(200, {"plugins": plugin_inventory(), "registry": [{"id": key, "name": value.get("name", key)} for key, value in registry().items()]})
                return
            if self.command == "GET" and self.path == "/v1/models":
                self.reply(200, {"models": model_inventory()})
                return
            if self.command == "GET" and parsed.path == "/v1/models/downloads":
                query = urllib.parse.parse_qs(parsed.query)
                actor_id = query.get("actorId", [None])[0]
                viewer_id = query.get("viewerId", [None])[0]
                if actor_id is not None and (not actor_id or len(actor_id) > 256):
                    raise ValueError("invalid actor id")
                if viewer_id is not None and (not viewer_id or len(viewer_id) > 256):
                    raise ValueError("invalid viewer id")
                self.reply(200, {"downloads": model_downloads_status(actor_id, viewer_id)})
                return
            if self.command == "GET" and parsed.path.startswith("/v1/models/download/"):
                query = urllib.parse.parse_qs(parsed.query)
                actor_id = query.get("actorId", [None])[0]
                if actor_id is not None and (not actor_id or len(actor_id) > 256):
                    raise ValueError("invalid actor id")
                job_id = parsed.path.rsplit("/", 1)[-1]
                self.reply(200, model_download_status(job_id, actor_id))
                return
            if (
                self.command == "POST"
                and parsed.path.startswith("/v1/models/download/")
                and parsed.path.endswith("/cancel")
            ):
                query = urllib.parse.parse_qs(parsed.query)
                actor_id = query.get("actorId", [None])[0]
                if actor_id is not None and (not actor_id or len(actor_id) > 256):
                    raise ValueError("invalid actor id")
                parts = [part for part in parsed.path.split("/") if part]
                if len(parts) != 5 or parts[:3] != ["v1", "models", "download"] or parts[4] != "cancel":
                    self.reply(404, {"error": "not_found"})
                    return
                self.reply(202, cancel_model_download(parts[3], actor_id))
                return
            if self.command == "POST" and self.path == "/v1/models/download":
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 32 * 1024:
                    raise ValueError("invalid request size")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("request body must be an object")
                self.reply(202, start_model_download(body))
                return
            if self.command == "POST" and self.path == "/v1/models/delete":
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 32 * 1024:
                    raise ValueError("invalid request size")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("request body must be an object")
                if not ACTION_LOCK.acquire(blocking=False):
                    raise RuntimeError("another ComfyUI model operation is already running")
                try:
                    self.reply(200, delete_model(body))
                finally:
                    ACTION_LOCK.release()
                return
            if self.command == "POST" and self.path == "/v1/plugins/actions":
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 64 * 1024:
                    raise ValueError("invalid request size")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("request body must be an object")
                self.reply(200, plugin_action(body))
                return
            self.reply(404, {"error": "not_found"})
        except ValueError as error:
            self.reply(400, {"error": "invalid_request", "message": str(error)})
        except Exception as error:  # noqa: BLE001 - redact command internals at API edge
            self.reply(500, {"error": "operation_failed", "message": safe_error(error)})

    def do_GET(self) -> None:  # noqa: N802
        self.dispatch()

    def do_POST(self) -> None:  # noqa: N802
        self.dispatch()


def main() -> None:
    if not TOKEN:
        raise SystemExit("COMFYUI_OPS_TOKEN is required")
    CUSTOM_NODES.mkdir(parents=True, exist_ok=True)
    MODELS.mkdir(parents=True, exist_ok=True)
    DEPENDENCY_OVERLAY.mkdir(parents=True, exist_ok=True)
    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    print(f"[comfyui-ops] listening on {BIND}:{PORT}", flush=True)
    ThreadingHTTPServer((BIND, PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
