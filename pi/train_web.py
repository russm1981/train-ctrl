#!/usr/bin/env python3
"""train-ctrl web server for the Pi.

Serves the track designer (web/), stores the layout, hands out firmware images to modules
during over-the-air updates, and passes update requests to the updater service.
Standard library only.
"""
import argparse
import hashlib
import json
import logging
import os
import socket
import tempfile
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

log = logging.getLogger("train-web")
ROOT = Path(__file__).resolve().parent.parent          # the release folder: pi/, web/, firmware/
MAX_LAYOUT = 4 * 1024 * 1024
# A release has firmware/*.bin; a source checkout keeps built images in firmware/dist/.
FW_DIR = ROOT / "firmware" if (ROOT / "firmware" / "manifest.json").exists() else ROOT / "firmware" / "dist"


def read_json(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return default


def write_atomic(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    with os.fdopen(fd, "w") as f:
        f.write(data)
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)


def local_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def aliases_from_layout(layout):
    """Modules given a MAC in the designer get their name as the MQTT id."""
    lines = ["# Written by train-ctrl from the layout's modules. Edits here are overwritten.\n"]
    for m in layout.get("modules", []):
        mac = "".join(c for c in str(m.get("mac", "")).lower() if c in "0123456789abcdef")
        name = "".join(c if c.isalnum() or c in "-_" else "-" for c in str(m.get("name", "")))
        if len(mac) == 12 and name:
            lines.append(f"{mac}: {name}\n")
    return "".join(lines)


class Handler(SimpleHTTPRequestHandler):
    server_version = "train-ctrl"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(ROOT / "web"), **kw)

    def log_message(self, fmt, *args):
        log.debug("%s %s", self.address_string(), fmt % args)

    def end_headers(self):
        if self.path.startswith("/api/") or self.path.endswith((".js", ".html", "/")):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def json(self, obj, status=HTTPStatus.OK):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---- GET ----
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/info":
            return self.json(self.server.info(self.headers.get("Host", "")))
        if path == "/api/layout":
            data = read_json(self.server.state / "layout.json")
            return self.json(data) if data else self.json({"error": "no layout yet"}, HTTPStatus.NOT_FOUND)
        if path.startswith("/fw/"):
            return self.firmware(path[4:])
        return super().do_GET()

    def firmware(self, name):
        if "/" in name or not name.endswith(".bin"):
            return self.send_error(HTTPStatus.NOT_FOUND)
        f = FW_DIR / name
        if not f.is_file():
            return self.send_error(HTTPStatus.NOT_FOUND)
        data = f.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("x-MD5", hashlib.md5(data).hexdigest())   # checked by ESP32 HTTPUpdate
        self.end_headers()
        self.wfile.write(data)
        log.info("served %s (%d bytes) to %s", name, len(data), self.address_string())

    # ---- PUT / POST ----
    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_LAYOUT:
            raise ValueError("too large")
        return self.rfile.read(n)

    def do_PUT(self):
        if self.path != "/api/layout":
            return self.send_error(HTTPStatus.NOT_FOUND)
        try:
            layout = json.loads(self.body())
            if not isinstance(layout, dict) or not isinstance(layout.get("pieces"), list):
                raise ValueError("not a layout")
        except ValueError as e:
            return self.json({"error": str(e)}, HTTPStatus.BAD_REQUEST)
        st = self.server.state
        old = st / "layout.json"
        if old.exists():       # keep a few previous versions
            backups = st / "backups"
            backups.mkdir(exist_ok=True)
            old.replace(backups / f"layout-{time.strftime('%Y%m%d-%H%M%S')}.json")
            for f in sorted(backups.glob("layout-*.json"))[:-20]:
                f.unlink()
        write_atomic(old, json.dumps(layout))
        write_atomic(st / "aliases.yaml", aliases_from_layout(layout))
        return self.json({"ok": True})

    def do_POST(self):
        if self.path != "/api/update":
            return self.send_error(HTTPStatus.NOT_FOUND)
        try:
            action = json.loads(self.body() or b"{}").get("action", "check")
        except ValueError:
            action = "check"
        if action not in ("check", "apply"):
            return self.json({"error": "action must be check or apply"}, HTTPStatus.BAD_REQUEST)
        # train-update.path (systemd) watches this file and runs the updater as root
        write_atomic(self.server.state / "update-request", action + "\n")
        return self.json({"ok": True, "action": action})


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, addr, state):
        self.state = Path(state)
        self.state.mkdir(parents=True, exist_ok=True)
        super().__init__(addr, Handler)

    def info(self, host_header):
        host = host_header.split(":")[0] or local_ip()
        version = (ROOT / "VERSION").read_text().strip() if (ROOT / "VERSION").exists() else "dev"
        manifest = read_json(FW_DIR / "manifest.json", {})
        update = read_json(self.state / "update.json", {})
        return {
            "version": version,
            "hostname": socket.gethostname(),
            "ip": local_ip(),
            "mqtt_ws": f"ws://{host}:9001",
            "update": update,
            "firmware": {k: v for k, v in manifest.items() if k in ("module", "bridge")},
            "reboot_needed": (self.state / "reboot-needed").read_text().strip() if (self.state / "reboot-needed").exists() else "",
        }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--port", type=int, default=80)
    p.add_argument("--bind", default="0.0.0.0")
    p.add_argument("--state", default="/var/lib/train-ctrl")
    p.add_argument("-v", "--verbose", action="store_true")
    a = p.parse_args()
    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    srv = Server((a.bind, a.port), a.state)
    log.info("serving %s on port %d", ROOT / "web", a.port)
    srv.serve_forever()


if __name__ == "__main__":
    main()
