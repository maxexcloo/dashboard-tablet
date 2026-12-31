#!/usr/bin/env python3
"""Serves the dashboard built into dist/ with its private files, passing its WebSocket and requests for calendars and
pictures on to Home Assistant, and favourite photos from Immich, so their credentials stay out of the browser."""

import contextlib
import http.client
import json
import os
import posixpath
import re
import socket
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
IMMICH_API_KEY = os.environ.get("IMMICH_API_KEY")
IMMICH_URL = os.environ.get("IMMICH_URL", "").rstrip("/")

# All the dashboard asks of Home Assistant's REST API: a calendar's events, a camera's latest picture, an image entity's
# picture (Bingo's map) and a person's uploaded photo. Matched whole, so there's no "..", encoded or not.
HA_PATHS = re.compile(
    r"/api/(?:"
    r"calendars/calendar\.[a-z0-9_]+"
    r"|camera_proxy/camera\.[a-z0-9_]+"
    r"|image_proxy/image\.[a-z0-9_]+"
    r"|image/serve/[0-9a-f]{32}/(?:original|[0-9]+x[0-9]+)"
    r")(?:\?[!-~]*)?"
)

# Private or mounted files, served from beside this script; everything else is in dist/.
UNBUNDLED = ("/memories/", "/people/")
VERSION = str(time.time_ns()).encode()


def required(name):
    """The environment variable's value, or exit saying what to fix."""
    if not (value := os.environ.get(name, "").strip()):
        sys.exit(f"{name} is not set; see Setup in README.md")
    return value


HA_ACCESS_TOKEN = required("HA_ACCESS_TOKEN")
HA_URL = required("HA_URL").rstrip("/")
if not HA_URL.startswith(("http://", "https://")):
    sys.exit("HA_URL must start with http:// or https://")
if not (ROOT / "settings.js").is_file():
    sys.exit(
        f"Cannot find {ROOT / 'settings.js'}\n"
        "Copy example/settings.js there and fill it in, or mount yours in the container."
    )


def auth_frame():
    """The WebSocket message that signs in to Home Assistant, masked as a client's must be."""
    message = json.dumps({"type": "auth", "access_token": HA_ACCESS_TOKEN}).encode()
    message = message.ljust(126)  # so its length always takes the two-byte form
    mask = os.urandom(4)
    masked = bytes(byte ^ mask[i % 4] for i, byte in enumerate(message))
    return struct.pack("!BBH", 0x81, 0x80 | 126, len(message)) + mask + masked


def relay(read, write, sockets):
    """Passes bytes on until either side closes or goes quiet, then hangs up on both."""
    try:
        while data := read(65536):
            write(data)
    except OSError:
        pass
    for each in sockets:
        with contextlib.suppress(OSError):  # already closed
            each.shutdown(socket.SHUT_RDWR)


def clean_path(path):
    return posixpath.normpath(
        urllib.parse.unquote(path.split("#", 1)[0].split("?", 1)[0])
    )


class Handler(SimpleHTTPRequestHandler):
    timeout = 90  # seconds, so a browser that has gone doesn't hold its thread for ever
    favourites = (0, b"")  # Immich's favourite photos, and when to ask again
    favourites_lock = threading.Lock()  # held while asking, so only one request does

    def do_GET(self):
        if not self.path.isascii() or "\0" in clean_path(self.path):
            self.send_error(400, "Malformed address")
        elif self.path == "/ha/api/websocket":
            self.websocket()
        elif self.path.startswith("/ha/"):
            self.proxy()
        elif self.path == "/immich/memories":
            self.memories()
        elif photo := re.fullmatch(r"/immich/photos/([0-9a-f-]{36})", self.path):
            if reply := self.immich(f"/api/assets/{photo[1]}/thumbnail?size=preview"):
                self.reply(*reply)
        elif self.path == "/version":
            self.reply(200, "text/plain", VERSION)
        else:
            super().do_GET()

    def end_headers(self):
        # Built files have a hash of their contents in their names.
        built = (
            clean_path(getattr(self, "path", "")).startswith("/assets/")
            and getattr(self, "status", 500) < 400
        )
        self.send_header(
            "Cache-Control",
            "public, max-age=31536000, immutable" if built else "no-store",
        )
        super().end_headers()

    def fetch(self, name, request):
        """The upstream's (status, content type, body), or None once an error has been sent."""
        try:
            try:
                response = urllib.request.urlopen(request, timeout=20)
            except urllib.error.HTTPError as error:
                response = error
            with response:
                content_type = response.headers["Content-Type"]
                return response.status, content_type, response.read()
        except (OSError, http.client.HTTPException):
            self.send_error(502, f"{name} unreachable")
            return None

    def find_favourites(self):
        """Asks Immich and caches its answer, with favourites_lock held; returns as fetch() does."""
        search = {
            "filter": {
                "isFavorite": {"eq": True},
                "trashedAt": {"eq": None},
                "type": {"eq": "IMAGE"},
                "visibility": {"eq": "timeline"},
            },
            "size": 1000,
            "withExif": True,
        }
        photos = []
        while True:
            if not (reply := self.immich("/api/search/metadata", search)):
                return None
            if reply[0] != 200:
                return reply
            try:
                found = json.loads(reply[2])["assets"]
                photos += [
                    {
                        "file": f"/immich/photos/{photo['id']}",
                        "date": photo["localDateTime"][:10],
                        "caption": (exif := photo.get("exifInfo") or {}).get(
                            "description"
                        )
                        or exif.get("city"),
                    }
                    for photo in found["items"]
                ]
                cursor = found["nextCursor"]
            except (AttributeError, KeyError, TypeError, ValueError):
                self.send_error(502, "Immich sent a malformed reply")
                return None
            if not cursor:
                break
            search["cursor"] = cursor
        body = json.dumps(photos).encode()
        Handler.favourites = (time.monotonic() + 300, body)
        return 200, "application/json", body

    def immich(self, path, search=None):
        """Immich's reply, as fetch() returns it."""
        if not (IMMICH_API_KEY and IMMICH_URL):
            self.send_error(503, "IMMICH_API_KEY and IMMICH_URL are not set")
            return None
        request = urllib.request.Request(
            IMMICH_URL + path,
            data=search and json.dumps(search).encode(),
            headers={"Content-Type": "application/json", "x-api-key": IMMICH_API_KEY},
        )
        return self.fetch("Immich", request)

    def memories(self):
        """Every favourite photo as {file, date, caption}, asking Immich at most every five minutes."""
        with Handler.favourites_lock:
            expires, body = Handler.favourites
            if time.monotonic() < expires:
                reply = 200, "application/json", body
            else:
                reply = self.find_favourites()
        # Outside the lock, so a slow browser holds up nobody else.
        if reply:
            self.reply(*reply)

    def proxy(self):
        path = self.path.removeprefix("/ha")
        if not HA_PATHS.fullmatch(path):
            self.send_error(404, "Not something the dashboard asks for")
            return
        request = urllib.request.Request(HA_URL + path)
        # Not sent on if Home Assistant redirects elsewhere.
        request.add_unredirected_header("Authorization", f"Bearer {HA_ACCESS_TOKEN}")
        if reply := self.fetch("Home Assistant", request):
            self.reply(*reply)

    def reply(self, status, content_type, body):
        self.send_response(status)
        if content_type:
            self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_response(self, code, message=None):
        self.status = code
        super().send_response(code, message)

    def translate_path(self, path):
        norm = clean_path(path)
        unbundled = norm == "/settings.js" or norm.startswith(UNBUNDLED)
        self.directory = str(ROOT if unbundled else ROOT / "dist")
        return super().translate_path(path)

    def websocket(self):
        """Joins the browser to Home Assistant's WebSocket, already signed in."""
        # Browsers let any site open a WebSocket here, so accept only the dashboard's own.
        host = self.headers["Host"]
        if not host or self.headers["Origin"] not in (
            f"http://{host}",
            f"https://{host}",
        ):
            self.send_error(403, "Not the dashboard's own page")
            return
        url = urllib.parse.urlsplit(HA_URL)
        secure = url.scheme == "https"
        connect = http.client.HTTPSConnection if secure else http.client.HTTPConnection
        names = ("Connection", "Upgrade", "Sec-WebSocket-Extensions")
        with contextlib.closing(connect(url.netloc, timeout=20)) as upstream:
            try:
                asked = (*names, "Sec-WebSocket-Key", "Sec-WebSocket-Version")
                headers = {
                    name: self.headers[name] for name in asked if self.headers[name]
                }
                upstream.request("GET", f"{url.path}/api/websocket", headers=headers)
                response = upstream.getresponse()
                if response.status != 101:
                    self.reply(
                        response.status,
                        response.headers["Content-Type"],
                        response.read(),
                    )
                    return
                # Ahead of anything from the browser. Home Assistant's replies pass through unchanged.
                upstream.sock.sendall(auth_frame())
            except (OSError, http.client.HTTPException):
                self.send_error(502, "Home Assistant unreachable")
                return
            self.protocol_version = "HTTP/1.1"  # browsers refuse to upgrade from 1.0
            self.send_response(101)
            for name in (*names, "Sec-WebSocket-Accept"):
                if value := response.headers[name]:
                    self.send_header(name, value)
            self.end_headers()
            # The dashboard pings every 30 seconds, so a quiet connection is a lost one.
            sockets = (self.connection, upstream.sock)
            upstream.sock.settimeout(self.timeout)
            # response.fp may already hold Home Assistant's first messages.
            replies = threading.Thread(
                target=relay, args=(response.fp.read1, self.wfile.write, sockets)
            )
            replies.start()
            relay(self.rfile.read1, upstream.sock.sendall, sockets)
            replies.join()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    print(f"Dashboard on http://localhost:{port}", flush=True)
    ThreadingHTTPServer(("", port), Handler).serve_forever()
