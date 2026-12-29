"""Runs serve.py's handler from a temporary folder, against a stand-in Home Assistant."""

import http.client
import importlib.util
import shutil
import socket
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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

    def test_malformed_request(self):
        address = ("127.0.0.1", self.server.server_port)
        with socket.create_connection(address, timeout=10) as connection:
            connection.sendall(b"GET / HTTP/nonsense\r\n\r\n")
            self.assertIn(b"400", connection.makefile("rb").read())
