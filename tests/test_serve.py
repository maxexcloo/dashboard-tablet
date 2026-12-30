"""Runs serve.py's handler from a temporary folder, against a stand-in Home Assistant."""

import http.client
import importlib.util
import json
import shutil
import socket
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

received = []  # each (path, Authorization) the stand-in was asked for


class Upstream(BaseHTTPRequestHandler):
    def do_GET(self):
        received.append((self.path, self.headers["Authorization"]))
        body = b'{"from": "upstream"}'
        self.send_response(404 if self.path == "/api/missing" else 200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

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
            "settings.js": f'"home-assistant-url": "http://127.0.0.1:{cls.upstream.server_port}/",',
        }
        for name, text in files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

        # serve.py finds its files beside itself.
        script = shutil.copy(Path(__file__).parents[1] / "serve.py", root)
        spec = importlib.util.spec_from_file_location("serve", script)
        cls.serve = importlib.util.module_from_spec(spec)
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
            "/settings.js?v=1": b'"home-assistant-url"',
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
            "/ha/api/calendars/calendar.a?start=1", {"Authorization": "Bearer token"}
        )
        self.assertEqual((response.status, body), (200, b'{"from": "upstream"}'))
        self.assertEqual(response.headers["Content-Type"], "application/json")
        self.assertEqual(
            received, [("/api/calendars/calendar.a?start=1", "Bearer token")]
        )

    def test_proxy_passes_on_errors(self):
        response, body = self.get("/ha/api/missing")
        self.assertEqual((response.status, body), (404, b'{"from": "upstream"}'))

    def test_proxy_covers_only_the_api(self):
        self.assertEqual(self.get("/ha/auth/token")[0].status, 404)
        self.assertEqual(received, [])

    def test_proxy_unreachable(self):
        with socket.socket() as unused:
            unused.bind(("127.0.0.1", 0))  # never listens, so connections are refused
            url = self.serve.HA_URL
            self.addCleanup(setattr, self.serve, "HA_URL", url)
            self.serve.HA_URL = f"http://127.0.0.1:{unused.getsockname()[1]}"
            self.assertEqual(self.get("/ha/api/states")[0].status, 502)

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

    def test_malformed_request(self):
        address = ("127.0.0.1", self.server.server_port)
        with socket.create_connection(address, timeout=10) as connection:
            connection.sendall(b"GET / HTTP/nonsense\r\n\r\n")
            self.assertIn(b"400", connection.makefile("rb").read())


class SettingsTest(unittest.TestCase):
    def run_with(self, settings):
        """What serve.py prints when it refuses to start with these settings."""
        with tempfile.TemporaryDirectory() as folder:
            script = shutil.copy(Path(__file__).parents[1] / "serve.py", folder)
            if settings is not None:
                Path(folder, "settings.js").write_text(settings, encoding="utf-8")
            result = subprocess.run(
                [sys.executable, script, "0"],
                capture_output=True,
                check=False,
                text=True,
                timeout=10,
            )
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("Traceback", result.stderr)
        return result.stderr

    def test_missing_settings(self):
        self.assertIn("Copy example/settings.js", self.run_with(None))

    def test_settings_without_a_url(self):
        for settings in ("", '"home-assistant-url": "",'):
            with self.subTest(settings):
                self.assertIn('no "home-assistant-url"', self.run_with(settings))
