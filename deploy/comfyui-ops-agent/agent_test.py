import importlib.util
import json
import os
import shutil
import tarfile
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock


AGENT_PATH = Path(__file__).with_name("agent.py")
SPEC = importlib.util.spec_from_file_location("comfyui_ops_agent_under_test", AGENT_PATH)
assert SPEC and SPEC.loader
agent = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(agent)


class AgentPluginSafetyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = Path(tempfile.mkdtemp(prefix="comfyui-ops-agent-test-"))
        self.addCleanup(lambda: shutil.rmtree(self.temporary, ignore_errors=True))
        self.custom_nodes = self.temporary / "custom_nodes"
        self.overlay = self.temporary / "python-overlay"
        self.backups = self.temporary / "backups"
        self.staging = self.temporary / "staging"
        self.models = self.temporary / "models"
        self.custom_nodes.mkdir()
        self.models.mkdir()
        self.overlay.mkdir()
        self.patches = [
            mock.patch.object(agent, "CUSTOM_NODES", self.custom_nodes),
            mock.patch.object(agent, "DEPENDENCY_OVERLAY", self.overlay),
            mock.patch.object(agent, "BACKUPS", self.backups),
            mock.patch.object(agent, "STAGING_DIR", self.staging),
            mock.patch.object(agent, "MODELS", self.models),
            mock.patch.object(agent, "LOCK_FILE", self.temporary / "maintenance.lock"),
        ]
        for patcher in self.patches:
            patcher.start()
            self.addCleanup(patcher.stop)
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS.clear()
            agent.MODEL_DOWNLOAD_CANCEL_EVENTS.clear()
            agent.MODEL_DOWNLOAD_TARGETS.clear()

    def test_rejected_install_keeps_existing_plugin_and_releases_lock(self) -> None:
        plugin = self.custom_nodes / "demo"
        plugin.mkdir()
        (plugin / "marker.txt").write_text("keep")
        with mock.patch.object(agent, "registry", return_value={}):
            with self.assertRaisesRegex(ValueError, "approved registry"):
                agent.plugin_action({"action": "install", "packageId": "demo"})
        self.assertEqual((plugin / "marker.txt").read_text(), "keep")
        self.assertFalse(agent.LOCK_FILE.exists())
        self.assertTrue(agent.ACTION_LOCK.acquire(blocking=False))
        agent.ACTION_LOCK.release()

    def test_dependency_installer_uses_a_separate_minimal_container(self) -> None:
        candidate = self.temporary / "candidate"
        candidate.mkdir()
        (candidate / "requirements.txt").write_text("demo-dependency==1.0\n")
        commands: list[list[str]] = []

        def capture(command: list[str], **_kwargs: object) -> str:
            commands.append(command)
            return ""

        with mock.patch.object(agent, "run", side_effect=capture):
            built = agent.build_dependency_overlay(candidate)
        self.addCleanup(lambda: shutil.rmtree(built, ignore_errors=True) if built else None)
        self.assertIsNotNone(built)
        command = commands[0]
        self.assertEqual(command[:3], ["docker", "run", "--rm"])
        self.assertIn("--read-only", command)
        self.assertIn("--cap-drop", command)
        joined = " ".join(command)
        self.assertIn(str(candidate.resolve()), joined)
        self.assertIn(str(built.resolve()), joined)
        self.assertNotIn("/home/bl/Services/minimax-comfyui/data/input", joined)
        self.assertNotIn("/home/bl/Services/minimax-comfyui/data/output", joined)
        self.assertNotIn("/home/bl/models", joined)

    def test_rollback_restores_the_last_snapshot_instead_of_snapshotting_current_state(self) -> None:
        plugin = self.custom_nodes / "demo"
        plugin.mkdir()
        (plugin / "marker.txt").write_text("old")
        self.backups.mkdir()
        backup = self.backups / "demo-1.tar.gz"
        with tarfile.open(backup, "w:gz") as archive:
            archive.add(plugin, arcname="demo")
        (plugin / "marker.txt").write_text("current")

        with mock.patch.object(agent, "restart_and_check", return_value=None):
            result = agent.plugin_action({"action": "rollback", "packageId": "demo"})
        self.assertTrue(result["ok"])
        self.assertEqual((plugin / "marker.txt").read_text(), "old")
        self.assertEqual(list(self.backups.glob("demo-*.tar.gz")), [backup])

    def test_model_paths_are_scoped_to_the_model_root_not_a_category_allowlist(self) -> None:
        target = agent.safe_model_path("future.category", "nested/demo.custom")
        self.assertEqual(target, (self.models / "future.category/nested/demo.custom").resolve())
        latent_upscale = agent.safe_model_path("latent_upscale_models", "upscaler.bin")
        self.assertEqual(latent_upscale, (self.models / "latent_upscale_models/upscaler.bin").resolve())

        for category in ("../outside", "nested/category", r"nested\category", ".", "..", "/tmp/models"):
            with self.subTest(category=category):
                with self.assertRaisesRegex(ValueError, "category"):
                    agent.safe_model_path(category, "demo.safetensors")
        with self.assertRaisesRegex(ValueError, "invalid model filename"):
            agent.safe_model_path("checkpoints", "../outside.safetensors")
        with self.assertRaisesRegex(ValueError, "invalid model filename"):
            agent.safe_model_path("checkpoints", "nested//demo.safetensors")
        with self.assertRaisesRegex(ValueError, "invalid model filename"):
            agent.safe_model_path("checkpoints", r"nested\demo.safetensors")

    def test_model_paths_reject_symlinked_categories_and_files(self) -> None:
        outside = self.temporary / "outside"
        outside.mkdir()
        category_link = self.models / "checkpoints"
        category_link.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlinked model categor"):
            agent.safe_model_path("checkpoints", "demo.safetensors")
        category_link.unlink()

        category = self.models / "checkpoints"
        category.mkdir()
        file_link = category / "linked.safetensors"
        file_link.symlink_to(outside / "model.safetensors")
        with self.assertRaisesRegex(ValueError, "symlinked model files"):
            agent.safe_model_path("checkpoints", "linked.safetensors")

    def test_model_inventory_and_delete_are_limited_to_the_model_root(self) -> None:
        model = self.models / "checkpoints" / "demo.safetensors"
        model.parent.mkdir()
        model.write_bytes(b"model")
        (model.parent / "notes.txt").write_text("ignore")
        hidden = model.parent / ".metadata"
        hidden.write_text("ignore")
        self.assertEqual(
            agent.model_inventory(),
            [{
                "category": "checkpoints",
                "filename": "demo.safetensors",
                "sizeBytes": 5,
                "modifiedAt": mock.ANY,
            }, {
                "category": "checkpoints",
                "filename": "notes.txt",
                "sizeBytes": 6,
                "modifiedAt": mock.ANY,
            }],
        )
        self.assertEqual(
            agent.delete_model({"category": "checkpoints", "filename": "demo.safetensors"}),
            {"ok": True, "category": "checkpoints", "filename": "demo.safetensors"},
        )
        self.assertFalse(model.exists())

    def test_delete_removes_the_completed_download_job_for_the_model(self) -> None:
        model = self.models / "latent_upscale_models" / "upscaler.safetensors"
        model.parent.mkdir()
        model.write_bytes(b"model")
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS["completed-job"] = {
                "jobId": "completed-job",
                "status": "completed",
                "category": "latent_upscale_models",
                "filename": "upscaler.safetensors",
                "updatedAt": int(time.time() * 1000),
            }
            agent.MODEL_DOWNLOAD_TARGETS["latent_upscale_models\0upscaler.safetensors"] = "completed-job"

        self.assertEqual(
            agent.delete_model({
                "category": "latent_upscale_models",
                "filename": "upscaler.safetensors",
            })["ok"],
            True,
        )
        self.assertEqual(agent.model_downloads_status(), [])
        self.assertFalse(model.exists())

    def test_delete_retry_is_idempotent_after_the_file_was_already_removed(self) -> None:
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS["lost-response-job"] = {
                "jobId": "lost-response-job",
                "status": "completed",
                "category": "latent_upscale_models",
                "filename": "already-removed.safetensors",
                "updatedAt": int(time.time() * 1000),
            }
        self.assertEqual(
            agent.delete_model({
                "category": "latent_upscale_models",
                "filename": "already-removed.safetensors",
            }),
            {
                "ok": True,
                "category": "latent_upscale_models",
                "filename": "already-removed.safetensors",
            },
        )
        self.assertEqual(agent.model_downloads_status(), [])

    def test_huggingface_blob_links_are_normalized_to_direct_file_links(self) -> None:
        blob = "https://huggingface.co/Lightricks/LTX-2.3-fp8/blob/main/model.safetensors?download=true"
        self.assertEqual(
            agent.normalize_model_download_url(blob),
            "https://huggingface.co/Lightricks/LTX-2.3-fp8/resolve/main/model.safetensors?download=true",
        )

    def test_html_model_response_is_rejected_without_leaving_a_partial_file(self) -> None:
        class HtmlResponse:
            headers = {"Content-Type": "text/html; charset=utf-8"}

            def __enter__(self) -> "HtmlResponse":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int = -1) -> bytes:
                return b"<!doctype html><html><body>Sign in</body></html>"

        class HtmlOpener:
            def open(self, _request: object, timeout: int = 0) -> HtmlResponse:
                return HtmlResponse()

        with mock.patch.object(agent.urllib.request, "build_opener", return_value=HtmlOpener()):
            with self.assertRaisesRegex(ValueError, "HTML"):
                agent.download_model({
                    "category": "checkpoints",
                    "filename": "bad.safetensors",
                    "url": "https://github.com/example/models/blob/main/bad.safetensors",
                })
        self.assertFalse((self.models / "checkpoints/bad.safetensors").exists())
        self.assertFalse((self.models / "checkpoints/.bad.safetensors.part").exists())

    def test_model_download_job_reports_progress_and_completion(self) -> None:
        class ModelResponse:
            headers = {"Content-Type": "application/octet-stream", "Content-Length": "4"}

            def __enter__(self) -> "ModelResponse":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int = -1) -> bytes:
                if getattr(self, "done", False):
                    return b""
                self.done = True
                return b"data"

        class ModelOpener:
            def open(self, _request: object, timeout: int = 0) -> ModelResponse:
                return ModelResponse()

        with mock.patch.object(agent.urllib.request, "build_opener", return_value=ModelOpener()):
            job = agent.start_model_download({
                "category": "checkpoints",
                "filename": "progress.safetensors",
                "url": "https://github.com/example/models/raw/main/progress.safetensors",
            })
            deadline = time.time() + 2
            status = agent.model_download_status(job["jobId"])
            while status["status"] in {"queued", "running"} and time.time() < deadline:
                time.sleep(0.01)
                status = agent.model_download_status(job["jobId"])
        self.assertEqual(status["status"], "completed")
        self.assertEqual(status["downloadedBytes"], 4)
        self.assertEqual(status["totalBytes"], 4)
        self.assertTrue((self.models / "checkpoints/progress.safetensors").exists())

    def test_model_download_jobs_run_in_parallel(self) -> None:
        started = threading.Barrier(2, timeout=2)

        class ModelResponse:
            headers = {"Content-Type": "application/octet-stream", "Content-Length": "4"}

            def __init__(self) -> None:
                self.done = False

            def __enter__(self) -> "ModelResponse":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int = -1) -> bytes:
                if self.done:
                    return b""
                self.done = True
                started.wait()
                return b"data"

        class ModelOpener:
            def open(self, _request: object, timeout: int = 0) -> ModelResponse:
                return ModelResponse()

        with mock.patch.object(agent.urllib.request, "build_opener", return_value=ModelOpener()):
            first = agent.start_model_download({
                "category": "checkpoints",
                "filename": "parallel-a.safetensors",
                "url": "https://github.com/example/models/raw/main/parallel-a.safetensors",
            })
            second = agent.start_model_download({
                "category": "checkpoints",
                "filename": "parallel-b.safetensors",
                "url": "https://github.com/example/models/raw/main/parallel-b.safetensors",
            })
            deadline = time.time() + 2
            statuses = [agent.model_download_status(first["jobId"]), agent.model_download_status(second["jobId"])]
            while any(status["status"] in {"queued", "running"} for status in statuses) and time.time() < deadline:
                time.sleep(0.01)
                statuses = [
                    agent.model_download_status(first["jobId"]),
                    agent.model_download_status(second["jobId"]),
                ]
        self.assertEqual([status["status"] for status in statuses], ["completed", "completed"])
        self.assertTrue((self.models / "checkpoints/parallel-a.safetensors").exists())
        self.assertTrue((self.models / "checkpoints/parallel-b.safetensors").exists())

    def test_model_download_list_is_shared_but_direct_cancel_is_actor_scoped(self) -> None:
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS.update({
                "job-a": {
                    "jobId": "job-a", "actorId": "key-a", "status": "running",
                    "startedAt": 2, "updatedAt": 2,
                },
                "job-b": {
                    "jobId": "job-b", "actorId": "key-b", "status": "running",
                    "startedAt": 1, "updatedAt": 1,
                },
        })
        self.assertEqual([item["jobId"] for item in agent.model_downloads_status()], ["job-a", "job-b"])
        self.assertTrue(agent.model_downloads_status(viewer_id="key-a")[0]["canCancel"])
        self.assertFalse(agent.model_downloads_status(viewer_id="key-b")[0]["canCancel"])
        self.assertNotIn("actorId", agent.model_download_status("job-a"))
        with self.assertRaisesRegex(ValueError, "does not exist"):
            agent.cancel_model_download("job-a", "key-b")
        self.assertEqual(agent.cancel_model_download("job-a", "key-a")["status"], "cancelling")

    def test_cancelling_download_is_retained_until_the_worker_finishes(self) -> None:
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS["cancelling-job"] = {
                "jobId": "cancelling-job",
                "actorId": "key-a",
                "status": "cancelling",
                "updatedAt": 1,
            }

        self.assertEqual(
            agent.model_download_status("cancelling-job")["status"],
            "cancelling",
        )

    def test_cancel_download_endpoint_enforces_actor_scope(self) -> None:
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS["route-job"] = {
                "jobId": "route-job",
                "actorId": "key-a",
                "status": "running",
                "updatedAt": int(time.time() * 1000),
            }

        server = ThreadingHTTPServer(("127.0.0.1", 0), agent.Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

        with mock.patch.object(agent, "TOKEN", "route-token"):
            connection = HTTPConnection("127.0.0.1", server.server_port)
            self.addCleanup(connection.close)
            connection.request(
                "POST",
                "/v1/models/download/route-job/cancel?actorId=key-b",
                headers={"Authorization": "Bearer route-token"},
            )
            response = connection.getresponse()
            self.assertEqual(response.status, 400)
            self.assertEqual(json.loads(response.read())["error"], "invalid_request")

            connection.request(
                "POST",
                "/v1/models/download/route-job/cancel?actorId=key-a",
                headers={"Authorization": "Bearer route-token"},
            )
            response = connection.getresponse()
            self.assertEqual(response.status, 202)
            self.assertEqual(json.loads(response.read())["status"], "cancelling")

    def test_cancelled_generic_download_removes_partial_file_and_finishes_cancelled(self) -> None:
        release = threading.Event()

        class ModelResponse:
            headers = {"Content-Type": "application/octet-stream", "Content-Length": "8"}

            def __enter__(self) -> "ModelResponse":
                return self

            def __exit__(self, *_args: object) -> None:
                return None

            def read(self, _size: int = -1) -> bytes:
                release.wait(2)
                if getattr(self, "done", False):
                    return b""
                self.done = True
                return b"partial"

        class ModelOpener:
            def open(self, _request: object, timeout: int = 0) -> ModelResponse:
                return ModelResponse()

        with mock.patch.object(agent.urllib.request, "build_opener", return_value=ModelOpener()):
            job = agent.start_model_download({
                "category": "checkpoints",
                "filename": "cancel.safetensors",
                "url": "https://github.com/example/models/raw/main/cancel.safetensors",
                "actorId": "key-a",
            })
            deadline = time.time() + 2
            while agent.model_download_status(job["jobId"])["status"] == "queued" and time.time() < deadline:
                time.sleep(0.01)
            self.assertEqual(agent.cancel_model_download(job["jobId"], "key-a")["status"], "cancelling")
            release.set()
            status = agent.model_download_status(job["jobId"])
            while status["status"] in {"queued", "running", "cancelling"} and time.time() < deadline:
                time.sleep(0.01)
                status = agent.model_download_status(job["jobId"])
        self.assertEqual(status["status"], "cancelled")
        self.assertFalse((self.models / "checkpoints/cancel.safetensors").exists())
        self.assertFalse((self.models / "checkpoints/.cancel.safetensors.part").exists())

    def test_huggingface_progress_monitor_reads_xet_cache_bytes_immediately(self) -> None:
        staging = self.temporary / "staging-download"
        xet_cache = self.temporary / "xet-cache"
        staging.mkdir()
        (xet_cache / "staging").mkdir(parents=True)
        xet_chunk = xet_cache / "staging" / "opaque-xet-chunk"
        xet_chunk.write_bytes(b"1234567")
        os.utime(xet_chunk, (time.time() + 1, time.time() + 1))
        with agent.DOWNLOADS_LOCK:
            agent.MODEL_DOWNLOADS["job-xet"] = {
                "jobId": "job-xet", "status": "running", "downloadedBytes": 0,
                "updatedAt": 1,
            }
        stop = threading.Event()
        stop.set()
        with mock.patch.dict(agent.os.environ, {"HF_XET_CACHE": str(xet_cache)}):
            agent._monitor_huggingface_progress("job-xet", staging, stop, total_bytes=10)
        self.assertEqual(agent.model_download_status("job-xet")["downloadedBytes"], 7)


if __name__ == "__main__":
    unittest.main()
