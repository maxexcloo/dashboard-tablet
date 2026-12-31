"""Runs serve.py's handler from a temporary folder, against a stand-in Home Assistant."""

import http.client
import importlib.util
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

TOKEN = "server-side-token"
UPGRADE = {
    "Connection": "Upgrade",
    "Sec-WebSocket-Key": "placeholder",
    "Sec-WebSocket-Version": "13",
    "Upgrade": "websocket",
}
received = []  # each (path, Authorization) the stand-in was asked for


def read_frame(file):
    """The text of a masked WebSocket message with a two-byte length."""
    first, second, length = struct.unpack("!BBH", file.read(4))
    assert (first, second) == (0x81, 0xFE)
    mask = file.read(4)
    return bytes(b ^ mask[i % 4] for i, b in enumerate(file.read(length)))


class Upstream(BaseHTTPRequestHandler):
    def do_GET(self):
        received.append((self.path, self.headers["Authorization"]))
        if self.headers["Upgrade"]:
            self.websocket()
            return
        if "garbled" in self.path:
            self.wfile.write(b"nonsense\r\n\r\n")
            return
        body = b'{"from": "upstream"}'
        self.send_response(404 if "missing" in self.path else 200)
        self.send_header("Content-Type", "application/json")
        missing = 1 if "truncated" in self.path else 0
        self.send_header("Content-Length", str(len(body) + missing))
        self.end_headers()
        self.wfile.write(body)

    def websocket(self):
        """Greets with its headers, notes the sign-in, then echoes what follows."""
        self.wfile.write(
            b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n"
            b"Upgrade: websocket\r\nSec-WebSocket-Accept: accepted\r\n\r\nhello"
        )
        received.append(json.loads(read_frame(self.rfile)))
        while data := self.rfile.read1():
            self.wfile.write(data)
        received.append("closed")

    def log_message(self, *args):
        pass


def start(test, handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    test.addClassCleanup(server.server_close)
    test.addClassCleanup(server.shutdown)
    return server


class ServeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        folder = tempfile.TemporaryDirectory()
        cls.addClassCleanup(folder.cleanup)
        root = Path(folder.name)
        cls.upstream = start(cls, Upstream)
        files = {
            "dist/assets/app-hash.js": "built",
            "dist/index.html": "index",
            "memories/memories.json": "[]",
            "people/alex.svg": "photo",
            "settings.js": "settings",
        }
        for name, text in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

        # serve.py finds its files beside itself.
        script = shutil.copy(Path(__file__).parents[1] / "serve.py", root)
        spec = importlib.util.spec_from_file_location("serve", script)
        cls.serve = importlib.util.module_from_spec(spec)
        environment = {
            "HA_ACCESS_TOKEN": f"{TOKEN}\n",
            "HA_URL": f"http://127.0.0.1:{cls.upstream.server_port}/",
        }
        with mock.patch.dict(os.environ, environment):
            spec.loader.exec_module(cls.serve)
        cls.serve.IMMICH_API_KEY = None

        class Handler(cls.serve.Handler):
            def log_message(self, *args):
                pass

        cls.server = start(cls, Handler)

    def setUp(self):
        received.clear()

    def get(self, path, headers=None):
        connection = http.client.HTTPConnection(
            "127.0.0.1", self.server.server_port, timeout=10
        )
        self.addCleanup(connection.close)
        connection.request("GET", path, headers=headers or {})
        response = connection.getresponse()
        return response, response.read()

    def test_clean_path(self):
        for path, expected in {
            "/a?b=/../c#d": "/a",
            "/assets/%2e%2e/index.html": "/index.html",
            "/people/../serve.py": "/serve.py",
        }.items():
            with self.subTest(path):
                self.assertEqual(self.serve.clean_path(path), expected)

    def test_files(self):
        for path, expected in {
            "/": b"index",
            "/memories/memories.json": b"[]",
            "/people/alex.svg": b"photo",
            "/settings.js?v=1": b"settings",
        }.items():
            with self.subTest(path):
                response, body = self.get(path)
                self.assertEqual(response.status, 200)
                self.assertTrue(body.startswith(expected))
                self.assertEqual(response.headers["Cache-Control"], "no-store")

    def test_files_beside_the_script_stay_private(self):
        for path in (
            "/serve.py",
            "/memories/../serve.py",
            "/people/%2e%2e/serve.py",
            "/settings.js/../serve.py",
        ):
            with self.subTest(path):
                self.assertEqual(self.get(path)[0].status, 404)

    def test_only_built_files_are_cached(self):
        for path, status, cached in (
            ("/assets/app-hash.js", 200, True),
            ("/assets/missing.js", 404, False),
            ("/assets/../index.html", 200, False),
        ):
            with self.subTest(path):
                response, _ = self.get(path)
                self.assertEqual(response.status, status)
                self.assertEqual(
                    "immutable" in response.headers["Cache-Control"], cached
                )

    def test_proxy(self):
        response, body = self.get(
            "/ha/api/calendars/calendar.a?start=1", {"Authorization": "Bearer other"}
        )
        self.assertEqual((response.status, body), (200, b'{"from": "upstream"}'))
        self.assertEqual(response.headers["Content-Type"], "application/json")
        self.assertEqual(
            received, [("/api/calendars/calendar.a?start=1", f"Bearer {TOKEN}")]
        )

    def test_proxy_passes_on_errors(self):
        response, body = self.get("/ha/api/calendars/calendar.missing")
        self.assertEqual((response.status, body), (404, b'{"from": "upstream"}'))

    def test_proxy_broken_replies(self):
        for name in ("garbled", "truncated"):
            with self.subTest(name):
                path = f"/ha/api/calendars/calendar.{name}"
                self.assertEqual(self.get(path)[0].status, 502)

    def test_proxy_covers_pictures(self):
        paths = (
            "/api/camera_proxy/camera.a?width=320&_=1",
            "/api/image_proxy/image.map_0?state=2026-01-02T03%3A04%3A05%2B00%3A00",
            f"/api/image/serve/{'0a' * 16}/512x512",
            f"/api/image/serve/{'0a' * 16}/original",
        )
        for path in paths:
            with self.subTest(path):
                self.assertEqual(self.get(f"/ha{path}")[0].status, 200)
        self.assertEqual(received, [(path, f"Bearer {TOKEN}") for path in paths])

    def test_proxy_covers_nothing_else(self):
        for path in (
            "/ha/api/",
            "/ha/api/calendars",
            "/ha/api/calendars/",
            "/ha/api/calendars/../states",
            "/ha/api/calendars/%2e%2e/states",
            "/ha/api/calendars/calendar.a/../../states",
            "/ha/api/calendars/calendar.a%2f..%2f..%2fstates",
            "/ha/api/camera_proxy/image.a",
            "/ha/api/camera_proxy_stream/camera.a",
            "/ha/api/config",
            "/ha/api/image/serve/../../states",
            "/ha/api/states",
            "/ha/api/websocket/",
            "/ha/auth/token",
            "/ha/local/photo.jpg",
        ):
            with self.subTest(path):
                self.assertEqual(self.get(path)[0].status, 404)
        self.assertEqual(received, [])

    def open_websocket(self, origin):
        """The connection, its reader and the reply's headers."""
        address = ("127.0.0.1", self.server.server_port)
        connection = socket.create_connection(address, timeout=10)
        self.addCleanup(connection.close)
        headers = {"Host": "dashboard.example", **UPGRADE}
        if origin:
            headers["Origin"] = origin
        lines = [f"{name}: {value}\r\n" for name, value in headers.items()]
        connection.sendall(
            f"GET /ha/api/websocket HTTP/1.1\r\n{''.join(lines)}\r\n".encode()
        )
        reader = connection.makefile("rb")
        self.addCleanup(reader.close)
        return connection, reader, b"".join(iter(reader.readline, b"\r\n"))

    def test_websocket_signs_in_for_the_browser(self):
        connection, reader, headers = self.open_websocket("https://dashboard.example")
        self.assertTrue(headers.startswith(b"HTTP/1.1 101 "))
        self.assertIn(b"Sec-WebSocket-Accept: accepted\r\n", headers)
        self.assertEqual(reader.read(5), b"hello")
        connection.sendall(b"ping")
        self.assertEqual(reader.read(4), b"ping")
        self.assertEqual(received[1], {"type": "auth", "access_token": TOKEN})
        connection.shutdown(socket.SHUT_WR)
        self.assertEqual(reader.read(), b"")
        for _ in range(100):
            if received[-1] == "closed":
                break
            time.sleep(0.05)
        self.assertEqual(received[-1], "closed")

    def test_websocket_refuses_other_sites(self):
        for origin in (None, "null", "https://other.example", "http://["):
            with self.subTest(origin):
                _, _, headers = self.open_websocket(origin)
                self.assertIn(b" 403 ", headers.splitlines()[0])
        self.assertEqual(received, [])

    def test_proxy_unreachable(self):
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))  # never listens, so connections are refused
            url = self.serve.HA_URL
            self.addCleanup(setattr, self.serve, "HA_URL", url)
            self.serve.HA_URL = f"http://127.0.0.1:{unused.getsockname()[1]}"
            path = "/ha/api/calendars/calendar.a"
            self.assertEqual(self.get(path)[0].status, 502)
            _, _, headers = self.open_websocket("https://dashboard.example")
            self.assertIn(b" 502 ", headers.splitlines()[0])

    def test_immich_needs_its_settings(self):
        self.assertEqual(self.get("/immich/memories")[0].status, 503)

    def favourites(self, answer):
        """Answers Immich searches with answer(), from an empty cache."""
        handler = self.serve.Handler
        for patch in (
            mock.patch.object(handler, "favourites", (0, b"")),
            mock.patch.object(handler, "immich", side_effect=answer),
        ):
            immich = patch.start()
            self.addCleanup(patch.stop)
        return immich

    def test_concurrent_memories_ask_immich_once(self):
        photo = {"id": "a", "localDateTime": "2026-01-02T03:04:05"}
        pages = {
            None: {"items": [photo], "nextCursor": "2"},
            "2": {"items": [photo | {"id": "b"}], "nextCursor": None},
        }

        def answer(path, search):
            time.sleep(0.05)  # long enough for every request to arrive
            page = {"assets": pages[search.get("cursor")]}
            return 200, "application/json", json.dumps(page).encode()

        immich = self.favourites(answer)
        with ThreadPoolExecutor(8) as pool:
            replies = list(pool.map(self.get, ["/immich/memories"] * 8))
        self.assertEqual(immich.call_count, len(pages))
        for response, body in replies:
            self.assertEqual(response.status, 200)
            self.assertEqual(
                [photo["file"] for photo in json.loads(body)],
                ["/immich/photos/a", "/immich/photos/b"],
            )

    def test_failed_memories_are_not_cached(self):
        empty = b'{"assets": {"items": [], "nextCursor": null}}'
        self.favourites(
            [(401, "text/plain", b"denied"), (200, "application/json", empty)]
        )
        response, body = self.get("/immich/memories")
        self.assertEqual((response.status, body), (401, b"denied"))
        response, body = self.get("/immich/memories")
        self.assertEqual((response.status, body), (200, b"[]"))

    def test_malformed_memories(self):
        bodies = (
            b"<html>",
            b"[]",
            b"{}",
            b'{"assets": {"items": ["a"], "nextCursor": null}}',
            b'{"assets": {"items": [{"id": "a"}], "nextCursor": null}}',
        )
        self.favourites([(200, "application/json", body) for body in bodies])
        for body in bodies:
            with self.subTest(body):
                self.assertEqual(self.get("/immich/memories")[0].status, 502)

    def test_malformed_request(self):
        address = ("127.0.0.1", self.server.server_port)
        with socket.create_connection(address, timeout=10) as connection:
            connection.sendall(b"GET / HTTP/nonsense\r\n\r\n")
            self.assertIn(b"400", connection.makefile("rb").read())

    def test_malformed_address(self):
        address = ("127.0.0.1", self.server.server_port)
        for path in (b"/ha/api/caf\xe9", b"/people/%00"):
            with (
                self.subTest(path),
                socket.create_connection(address, timeout=10) as connection,
            ):
                connection.sendall(b"GET " + path + b" HTTP/1.0\r\n\r\n")
                self.assertIn(b" 400 ", connection.makefile("rb").readline())
        self.assertEqual(received, [])

    def test_silent_connections_are_closed(self):
        address = ("127.0.0.1", self.server.server_port)
        handler = self.server.RequestHandlerClass
        with (
            mock.patch.object(handler, "timeout", 0.1),
            socket.create_connection(address, timeout=10) as connection,
        ):
            self.assertEqual(connection.recv(1), b"")


class SettingsTest(unittest.TestCase):
    def run_with(self, settings=True, **environment):
        """What serve.py prints when it refuses to start with these settings."""
        with tempfile.TemporaryDirectory() as folder:
            script = shutil.copy(Path(__file__).parents[1] / "serve.py", folder)
            if settings:
                Path(folder, "settings.js").touch()
            result = subprocess.run(
                [sys.executable, script, "0"],
                capture_output=True,
                check=False,
                env={"HA_ACCESS_TOKEN": TOKEN, "HA_URL": "http://ha.example"}
                | environment,
                text=True,
                timeout=10,
            )
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("Traceback", result.stderr)
        self.assertNotIn(TOKEN, result.stderr)
        return result.stderr

    def test_missing_settings(self):
        self.assertIn("Copy example/settings.js", self.run_with(settings=False))

    def test_missing_environment(self):
        for name in ("HA_ACCESS_TOKEN", "HA_URL"):
            with self.subTest(name):
                self.assertIn(f"{name} is not set", self.run_with(**{name: " "}))

    def test_url_without_a_scheme(self):
        self.assertIn("must start with", self.run_with(HA_URL="ha.example:8123"))
