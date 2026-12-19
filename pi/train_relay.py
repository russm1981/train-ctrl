#!/usr/bin/env python3
"""Train relay: ESP-NOW bridge (serial) <-> MQTT (Mosquitto).

Module messages are published under  train/module/<id>/...
Commands are taken from              train/module/<id>/cmd/<type>   (JSON payload)

<id> is the alias from aliases.yaml, or the module MAC (12 hex digits).
See README.md for the full topic list.
"""
import argparse
import json
import logging
import os
import queue
import socket
import time
from pathlib import Path

import paho.mqtt.client as mqtt
import serial

log = logging.getLogger("train-relay")

RETAINED = {"hello", "st"}           # last value is useful to anything that connects later
OFFLINE_AFTER_S = 35                 # modules send st every 10 s


def load_config(path):
    """/etc/train-ctrl/config.yaml - Wi-Fi details used only to hand to modules during an update."""
    if not path or not Path(path).exists():
        return {}
    try:
        import yaml
        return yaml.safe_load(Path(path).read_text()) or {}
    except Exception as e:  # noqa: BLE001 - a bad config must not stop the relay
        log.warning("config %s: %s", path, e)
        return {}


def local_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))   # no packet is sent; this just picks the outgoing interface
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def load_aliases(path):
    """aliases.yaml:  aabbccddeeff: junction-1"""
    if not path or not Path(path).exists():
        return {}
    text = Path(path).read_text()
    try:
        import yaml
        data = yaml.safe_load(text) or {}
    except ImportError:              # tiny fallback parser: "mac: name" per line
        data = {}
        for line in text.splitlines():
            line = line.split("#", 1)[0].strip()
            if ":" in line:
                k, v = line.split(":", 1)
                data[k.strip()] = v.strip().strip("'\"")
    return {str(k).lower().replace(":", ""): str(v) for k, v in data.items()}


class Relay:
    def __init__(self, args):
        self.args = args
        self.base = args.base.rstrip("/")
        self.aliases_mtime = 0
        self.reload_aliases()
        self.config = load_config(args.config)
        self.last_seen = {}          # mac -> time of last message
        self.online = {}             # mac -> bool
        self.state = {}              # mac -> {key: (type, payload)} last commanded state, replayed after hello
        self.tx = queue.Queue()
        self.ser = None
        self.bridge_mac = None

        try:      # paho-mqtt 2.x
            self.mqtt = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="train-relay")
        except AttributeError:   # paho-mqtt 1.x (Raspberry Pi OS Bookworm package)
            self.mqtt = mqtt.Client(client_id="train-relay")
        if args.mqtt_user:
            self.mqtt.username_pw_set(args.mqtt_user, args.mqtt_password)
        self.mqtt.will_set(f"{self.base}/bridge/status", "offline", qos=1, retain=True)
        self.mqtt.on_connect = self.on_connect
        self.mqtt.on_message = self.on_message

    def reload_aliases(self):
        try:
            mtime = os.path.getmtime(self.args.aliases)
        except OSError:
            mtime = 0
        if mtime == self.aliases_mtime and hasattr(self, "aliases"):
            return
        self.aliases_mtime = mtime
        self.aliases = load_aliases(self.args.aliases)
        self.by_name = {v: k for k, v in self.aliases.items()}
        log.info("aliases: %d modules named", len(self.aliases))

    # ---------- firmware updates ----------
    def firmware(self, kind):
        """Path, version and URL of the firmware image the Pi serves for 'module' or 'bridge'."""
        fw_dir = Path(self.args.firmware_dir)
        try:
            manifest = json.loads((fw_dir / "manifest.json").read_text())
        except (OSError, ValueError):
            manifest = {}
        entry = manifest.get(kind) or {}
        path = fw_dir / entry.get("file", f"{kind}.bin")
        if not path.exists():
            return None
        host = self.config.get("pi_address") or local_ip()
        port = int(self.config.get("web_port", 80))
        hostport = host if port == 80 else f"{host}:{port}"
        return {"url": f"http://{hostport}/fw/{path.name}", "version": entry.get("version", "?")}

    def ota_payload(self, kind):
        fw = self.firmware(kind)
        wifi = self.config.get("wifi") or {}
        if not fw:
            return None, "no firmware image on the Pi"
        if not wifi.get("ssid"):
            return None, "set wifi.ssid and wifi.password in /etc/train-ctrl/config.yaml"
        return {"t": "ota", "u": fw["url"], "w": wifi["ssid"], "k": wifi.get("password", ""), "v": fw["version"]}, None

    # ---------- naming ----------
    def mod_id(self, mac):
        return self.aliases.get(mac, mac)

    def mac_for(self, ident):
        ident = ident.lower().replace(":", "")
        if ident in self.by_name:
            return self.by_name[ident]
        if len(ident) == 12 and all(c in "0123456789abcdef" for c in ident):
            return ident
        return None

    def pub(self, topic, payload, retain=False, qos=0):
        if not isinstance(payload, (str, bytes)):
            payload = json.dumps(payload, separators=(",", ":"))
        self.mqtt.publish(f"{self.base}/{topic}", payload, qos=qos, retain=retain)

    # ---------- MQTT side ----------
    def on_connect(self, client, userdata, flags, reason, *props):
        log.info("MQTT connected (%s)", reason)
        client.subscribe(f"{self.base}/module/+/cmd/#", qos=1)
        client.subscribe(f"{self.base}/bridge/cmd", qos=1)
        self.pub("bridge/status", "online" if self.ser else "offline", retain=True, qos=1)

    def on_message(self, client, userdata, msg):
        parts = msg.topic[len(self.base) + 1:].split("/")
        try:
            payload = msg.payload.decode().strip()
            if parts[:2] == ["bridge", "cmd"]:
                if len(parts) >= 3 and parts[2] == "ota":
                    data, err = self.ota_payload("bridge")
                    if err:
                        self.pub("bridge/log", f"OTA not started: {err}")
                        return
                    data.pop("t")
                    self.tx.put("OTA " + json.dumps(data, separators=(",", ":")))
                    return
                # raw bridge line, e.g. "AUTO 0" or "WELCOME aabbccddeeff"
                self.tx.put(payload)
                return
            # module/<id>/cmd[/<type>]
            mac = self.mac_for(parts[1])
            if not mac:
                log.warning("unknown module %s", parts[1])
                return
            data = json.loads(payload) if payload else {}
            if not isinstance(data, dict):
                raise ValueError("payload must be a JSON object")
            if len(parts) >= 4:
                data["t"] = parts[3]
            if "t" not in data:
                raise ValueError("no message type")
            if data["t"] == "ota":
                ota, err = self.ota_payload(data.get("fw", "module"))
                if err:
                    self.pub(f"module/{self.mod_id(mac)}/ota", {"ok": 0, "err": err})
                    return
                log.info("OTA %s -> %s", self.mod_id(mac), ota["v"])
                self.pub(f"module/{self.mod_id(mac)}/ota", {"started": 1, "v": ota["v"]})
                data = ota
            self.send(mac, data)
        except (ValueError, json.JSONDecodeError) as e:
            log.warning("bad command on %s: %s", msg.topic, e)

    def send(self, mac, data, remember=True):
        data.pop("s", None)
        line = json.dumps(data, separators=(",", ":"))
        if len(line) > 250:
            log.warning("command for %s too long (%d bytes)", mac, len(line))
            return
        if remember:
            self.remember(mac, data)
        self.tx.put(f"TX {mac} {line}")

    def remember(self, mac, data):
        """Keep the latest signal/servo state so it can be restored when a module reboots."""
        t = data.get("t")
        st = self.state.setdefault(mac, {})
        if t == "px":
            st[f"px/{data.get('c', 0)}/{data.get('o', 0)}"] = dict(data)
        elif t == "bri":
            st[f"bri/{data.get('c', 0)}"] = dict(data)
        elif t == "servo":
            st[f"servo/{data.get('i')}"] = dict(data)

    # ---------- serial side ----------
    def handle_line(self, line):
        kind, _, rest = line.partition(" ")
        if kind == "RX":
            mac, rssi, js = rest.split(" ", 2)
            self.on_module(mac, int(rssi), json.loads(js))
        elif kind == "SENT":
            mac, seq, result = rest.split(" ")
            if result != "OK":
                self.pub(f"module/{self.mod_id(mac)}/txfail", seq)
                log.warning("delivery to %s failed", self.mod_id(mac))
        elif kind == "JOIN":
            log.info("module %s asking to pair", rest)
            self.pub("bridge/join", rest)
        elif kind == "READY":
            self.bridge_mac = rest.split(" ")[0]
            log.info("bridge ready: %s", rest)
            self.pub("bridge/info", rest, retain=True)
        elif kind == "OTA":
            log.info("bridge OTA: %s", rest)
            self.pub("bridge/ota", rest)
        elif kind == "ERR":
            log.warning("bridge: %s", rest)
            self.pub("bridge/log", line)
        else:
            self.pub("bridge/log", line)

    def on_module(self, mac, rssi, msg):
        mid = self.mod_id(mac)
        t = msg.pop("t", "unknown")
        self.last_seen[mac] = time.time()
        if not self.online.get(mac):
            self.online[mac] = True
            self.pub(f"module/{mid}/online", "1", retain=True, qos=1)
        if t in ("st", "hello"):
            msg["rssi_bridge"] = rssi
        self.pub(f"module/{mid}/{t}", msg, retain=t in RETAINED)

        # convenience topics with simple retained values
        if t == "det":
            self.pub(f"module/{mid}/sensor/{msg.get('i')}", "ON" if msg.get("on") else "OFF", retain=True)
        elif t == "servo" and msg.get("done"):
            val = msg.get("pos", msg.get("us"))
            self.pub(f"module/{mid}/servo/{msg.get('i')}/state", str(val), retain=True)
        elif t == "pass":
            self.pub(f"module/{mid}/site/{msg.get('site')}/pass", msg)
        elif t == "tag":
            self.pub(f"module/{mid}/site/{msg.get('site')}/tag", msg.get("uid", ""))
        elif t == "hello":
            log.info("hello from %s %s", mid, msg)
            self.restore(mac)

    def restore(self, mac):
        """A module that boots has dark signals: resend the last commanded state.
        Servos are not moved, because the module remembers their positions itself."""
        for key, data in list(self.state.get(mac, {}).items()):
            if not key.startswith("servo/"):
                self.send(mac, dict(data), remember=False)

    def watchdog(self):
        now = time.time()
        if now - getattr(self, "_alias_check", 0) > 2:
            self._alias_check = now
            self.reload_aliases()
        for mac, seen in list(self.last_seen.items()):
            if self.online.get(mac) and now - seen > OFFLINE_AFTER_S:
                self.online[mac] = False
                self.pub(f"module/{self.mod_id(mac)}/online", "0", retain=True, qos=1)
                log.info("module %s offline", self.mod_id(mac))

    def serial_loop(self):
        while True:
            try:
                self.ser = serial.Serial(self.args.port, self.args.baud, timeout=0.05)
                log.info("serial open %s @ %d", self.args.port, self.args.baud)
                self.ser.reset_input_buffer()
                self.ser.write(b"INFO\n")
                self.pub("bridge/status", "online", retain=True, qos=1)
                buf = b""
                while True:
                    while not self.tx.empty():
                        self.ser.write((self.tx.get() + "\n").encode())
                    buf += self.ser.read(512)
                    while b"\n" in buf:
                        raw, buf = buf.split(b"\n", 1)
                        line = raw.decode(errors="replace").strip()
                        if not line:
                            continue
                        try:
                            self.handle_line(line)
                        except (ValueError, json.JSONDecodeError) as e:
                            log.warning("bad line %r: %s", line, e)
                    self.watchdog()
            except serial.SerialException as e:
                log.error("serial: %s - retrying in 3 s", e)
                self.ser = None
                self.pub("bridge/status", "offline", retain=True, qos=1)
                time.sleep(3)

    def run(self):
        self.mqtt.connect_async(self.args.mqtt, self.args.mqtt_port, keepalive=30)
        self.mqtt.loop_start()
        self.serial_loop()


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--port", default="/dev/serial0")
    p.add_argument("--baud", type=int, default=460800)
    p.add_argument("--mqtt", default="localhost")
    p.add_argument("--mqtt-port", type=int, default=1883)
    p.add_argument("--mqtt-user")
    p.add_argument("--mqtt-password")
    p.add_argument("--base", default="train", help="topic prefix")
    p.add_argument("--aliases", default="/var/lib/train-ctrl/aliases.yaml")
    p.add_argument("--config", default="/etc/train-ctrl/config.yaml")
    p.add_argument("--firmware-dir", default="/opt/train-ctrl/current/firmware")
    p.add_argument("-v", "--verbose", action="store_true")
    args = p.parse_args()
    logging.basicConfig(level=logging.DEBUG if args.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    Relay(args).run()


if __name__ == "__main__":
    main()
