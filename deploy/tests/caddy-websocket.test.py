#!/usr/bin/env python3
"""Exercise the Caddy template against a disposable HTTP/WebSocket upstream."""

import base64
import hashlib
import http.client
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_GET(self):
        connection = self.headers.get("Connection", "")
        upgrade = self.headers.get("Upgrade", "")
        key = self.headers.get("Sec-WebSocket-Key")
        if connection.lower() == "upgrade" and upgrade.lower() == "websocket" and key:
            accept = base64.b64encode(hashlib.sha1(
                (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()
            ).digest()).decode()
            self.send_response(101)
            self.send_header("Connection", "Upgrade")
            self.send_header("Upgrade", "websocket")
            self.send_header("Sec-WebSocket-Accept", accept)
            self.end_headers()
            # The client sends one small masked text frame.
            header = self.rfile.read(2)
            mask = self.rfile.read(4)
            data = self.rfile.read(header[1] & 127)
            payload = bytes(value ^ mask[index % 4] for index, value in enumerate(data))
            self.wfile.write(bytes([0x81, len(payload)]) + payload)
            self.wfile.flush()
            self.close_connection = True
        else:
            data = json.dumps({"connection": connection, "upgrade": upgrade}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)


@unittest.skipUnless(shutil.which("caddy"), "Caddy is not installed")
class CaddyWebSocketTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.temp = tempfile.TemporaryDirectory()
        cls.port = free_port()
        cls.prod_port = free_port()
        template = Path(os.environ.get(
            "CADDY_TEMPLATE",
            str(Path(__file__).resolve().parents[1] / "caddy/Caddyfile.example"),
        )).read_text()
        template = template.replace(
            "auto_https ignore_loaded_certs", "admin off\n\tauto_https off"
        )
        config = Path(cls.temp.name) / "Caddyfile"
        config.write_text(template)
        env = dict(os.environ,
                   AI_PROXY_MATRIX_DOMAIN=f"http://127.0.0.1:{cls.port}",
                   AI_PROXY_MATRIX_HTTP_DOMAIN=f"http://127.0.0.1:{cls.prod_port}",
                   AI_PROXY_MATRIX_UPSTREAM=f"127.0.0.1:{cls.server.server_port}",
                   AI_PROXY_PROD_DOMAIN=f"http://127.0.0.1:{cls.prod_port}",
                   AI_PROXY_PREVIEW_DOMAIN=f"http://127.0.0.1:{cls.port}",
                   AI_PROXY_PORT_PROD=str(cls.server.server_port),
                   AI_PROXY_PORT_PREVIEW=str(cls.server.server_port))
        cls.log = open(Path(cls.temp.name) / "caddy.log", "w+")
        cls.process = subprocess.Popen(
            ["caddy", "run", "--config", str(config), "--adapter", "caddyfile"],
            env=env, stdout=cls.log, stderr=cls.log,
        )
        try:
            for _ in range(100):
                if cls.process.poll() is not None:
                    cls.log.seek(0)
                    raise RuntimeError(cls.log.read())
                try:
                    with socket.create_connection(("127.0.0.1", cls.port), timeout=0.1):
                        return
                except OSError:
                    time.sleep(0.05)
            raise RuntimeError("Disposable Caddy did not become ready")
        except Exception:
            cls.tearDownClass()
            raise

    @classmethod
    def tearDownClass(cls):
        cls.process.terminate()
        cls.process.wait(timeout=10)
        cls.log.close()
        cls.server.shutdown()
        cls.server.server_close()
        cls.temp.cleanup()

    def test_http_connection_header_is_cleared(self):
        for port in (self.port, self.prod_port):
            with self.subTest(port=port):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                try:
                    conn.request("GET", "/", headers={"Connection": "keep-alive"})
                    response = conn.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(json.loads(response.read())["connection"], "")
                finally:
                    conn.close()

    def test_websocket_upgrade_and_frame_roundtrip(self):
        for port in (self.port, self.prod_port):
            for connection, upgrade in (
                ("Upgrade", "websocket"),
                ("keep-alive, uPgRaDe", "WebSocket"),
            ):
                with self.subTest(port=port, connection=connection):
                    with socket.create_connection(("127.0.0.1", port), timeout=3) as sock:
                        sock.settimeout(3)
                        key = base64.b64encode(b"0123456789abcdef").decode()
                        sock.sendall((
                            f"GET /ws HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                            f"Connection: {connection}\r\nUpgrade: {upgrade}\r\n"
                            f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
                        ).encode())
                        stream = sock.makefile("rb")
                        try:
                            self.assertIn(b" 101 ", stream.readline())
                            while stream.readline() not in (b"\r\n", b""):
                                pass
                            payload = b"hello"
                            mask = b"\x01\x02\x03\x04"
                            sock.sendall(bytes([0x81, 0x80 | len(payload)]) + mask + bytes(
                                value ^ mask[index % 4] for index, value in enumerate(payload)
                            ))
                            self.assertEqual(stream.read(2), b"\x81\x05")
                            self.assertEqual(stream.read(5), payload)
                        finally:
                            stream.close()

    def test_missing_upgrade_token_does_not_select_websocket(self):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=3)
        try:
            conn.request("GET", "/", headers={
                "Connection": "notupgrade", "Upgrade": "websocket",
                "Sec-WebSocket-Key": base64.b64encode(b"0123456789abcdef").decode(),
            })
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            self.assertEqual(json.loads(response.read())["connection"], "")
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
