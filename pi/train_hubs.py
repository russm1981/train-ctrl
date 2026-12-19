#!/usr/bin/env python3
"""train-ctrl hub service: LEGO Powered Up train hubs over Bluetooth LE <-> MQTT.

  train/hubs/cmd/scan              start a 10 s scan; each LEGO hub seen is published to
  train/hubs/found                 {addr, name, kind, rssi}
  train/hub/<addr>/cmd/power       {"p": -100..100}  motor power (sign = direction)
  train/hub/<addr>/state           {connected, bat, rssi, name}  (retained)

The hubs to keep connected are the ones paired to trains in the saved layout
(/var/lib/train-ctrl/layout.json). Safety: a hub that hears no power command for 5 s is
stopped, so trains stop if the controlling page is closed or the network drops.

Speaks the LEGO Wireless Protocol 3.0 directly; needs `bleak` (python3-bleak).
"""
import argparse
import asyncio
import json
import logging
import time
from pathlib import Path

import paho.mqtt.client as mqtt

try:
    from bleak import BleakClient, BleakScanner
except ImportError:  # allows the message helpers to be tested without Bluetooth
    BleakClient = BleakScanner = None

log = logging.getLogger("train-hubs")

LEGO_COMPANY_ID = 0x0397
LWP_SERVICE = "00001623-1212-efde-1623-785feabcd123"
LWP_CHAR = "00001624-1212-efde-1623-785feabcd123"
KINDS = {0x20: "DUPLO train base", 0x40: "BOOST Move hub", 0x41: "City hub 88009",
         0x42: "Remote 88010", 0x80: "Technic hub 88012"}
PORTS = {"A": 0x00, "B": 0x01}
LED_PORT = 0x32
LED_COLOURS = {"off": 0, "blue": 3, "green": 6, "yellow": 7, "red": 9, "white": 10}
WATCHDOG_S = 5.0


# ---- LWP3 messages: [length, hub id 0, message type, payload...] -------------------
def lwp(*payload):
    body = bytes([0x00, *payload])
    return bytes([len(body) + 1]) + body


def motor_power(port, power):
    """Port output command, WriteDirectModeData, mode 0 (StartPower), -100..100."""
    p = max(-100, min(100, int(power)))
    return lwp(0x81, port, 0x11, 0x51, 0x00, p & 0xFF)


def led_colour(index):
    return lwp(0x81, LED_PORT, 0x11, 0x51, 0x00, index)


def battery_updates():
    """Hub property 0x06 (battery %), operation 0x02: enable updates."""
    return lwp(0x01, 0x06, 0x02)


def parse_battery(data):
    if len(data) >= 6 and data[2] == 0x01 and data[3] == 0x06 and data[4] == 0x06:
        return data[5]
    return None


def hub_kind(manufacturer_data):
    raw = manufacturer_data.get(LEGO_COMPANY_ID)
    if not raw or len(raw) < 2:
        return None
    return KINDS.get(raw[1], f"LEGO hub 0x{raw[1]:02x}")


# ---- hubs -------------------------------------------------------------------
class Hub:
    def __init__(self, addr):
        self.addr = addr
        self.client = None
        self.connected = False
        self.connecting = False
        self.name = ""
        self.port = PORTS["A"]
        self.power = 0
        self.sent = None
        self.last_cmd = 0.0
        self.bat = None
        self.rssi = None
        self.seen = 0.0

    def state(self):
        return {"connected": int(self.connected), "bat": self.bat, "rssi": self.rssi, "name": self.name}


class Service:
    def __init__(self, args):
        self.args = args
        self.hubs = {}            # addr -> Hub
        self.wanted = {}          # addr -> port letter, from the layout
        self.scan_until = 0.0
        self.loop = None
        self.mqtt = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id="train-hubs") \
            if hasattr(mqtt, "CallbackAPIVersion") else mqtt.Client(client_id="train-hubs")
        self.mqtt.on_connect = self.on_connect
        self.mqtt.on_message = self.on_message

    # MQTT (runs in paho's thread; hand work to the asyncio loop)
    def on_connect(self, client, userdata, flags, reason, *props):
        log.info("MQTT connected (%s)", reason)
        client.subscribe("train/hub/+/cmd/#")
        client.subscribe("train/hubs/cmd/#")

    def on_message(self, client, userdata, msg):
        parts = msg.topic.split("/")
        try:
            data = json.loads(msg.payload or b"{}")
        except ValueError:
            data = {}
        if parts[:3] == ["train", "hubs", "cmd"] and parts[3] == "scan":
            self.loop.call_soon_threadsafe(self.start_scan, float(data.get("s", 10)))
        elif len(parts) == 5 and parts[1] == "hub" and parts[4] == "power":
            addr = parts[2].upper()
            self.loop.call_soon_threadsafe(self.set_power, addr, data.get("p", 0))

    def pub(self, topic, obj, retain=False):
        self.mqtt.publish(topic, json.dumps(obj), retain=retain)

    def start_scan(self, seconds):
        self.scan_until = time.monotonic() + seconds
        log.info("scanning for hubs for %.0f s", seconds)

    def hub(self, addr):
        if addr not in self.hubs:
            self.hubs[addr] = Hub(addr)
        return self.hubs[addr]

    def set_power(self, addr, p):
        h = self.hub(addr)
        h.power = max(-100, min(100, int(p or 0)))
        h.last_cmd = time.monotonic()
        asyncio.ensure_future(self.write_power(h))

    async def write_power(self, h, force=False):
        if not h.connected or (h.sent == h.power and not force):
            return
        try:
            await h.client.write_gatt_char(LWP_CHAR, motor_power(h.port, h.power), response=False)
            h.sent = h.power
        except Exception as e:  # noqa: BLE001 - Bluetooth errors vary by stack
            log.warning("%s: write failed: %s", h.addr, e)

    # Bluetooth
    def on_advert(self, device, adv):
        kind = hub_kind(adv.manufacturer_data or {})
        if not kind:
            return
        addr = device.address.upper()
        h = self.hub(addr)
        h.name = adv.local_name or device.name or h.name or "Hub"
        h.rssi = adv.rssi
        h.seen = time.monotonic()
        if time.monotonic() < self.scan_until:
            self.pub("train/hubs/found", {"addr": addr, "name": h.name, "kind": kind, "rssi": adv.rssi})
        if addr in self.wanted and not h.connected and not h.connecting:
            asyncio.ensure_future(self.connect(h))

    async def connect(self, h):
        h.connecting = True
        try:
            client = BleakClient(h.addr, disconnected_callback=lambda c: self.loop.call_soon_threadsafe(self.lost, h))
            await client.connect(timeout=15)
            h.client = client
            h.connected = True
            h.port = PORTS.get(self.wanted.get(h.addr, "A"), 0)
            await client.start_notify(LWP_CHAR, lambda _c, data: self.on_notify(h, bytes(data)))
            await client.write_gatt_char(LWP_CHAR, battery_updates(), response=False)
            await client.write_gatt_char(LWP_CHAR, led_colour(LED_COLOURS["green"]), response=False)
            h.sent = None
            h.power = 0
            await self.write_power(h, force=True)
            log.info("connected to %s (%s)", h.name, h.addr)
        except Exception as e:  # noqa: BLE001
            log.warning("%s: connect failed: %s", h.addr, e)
            h.connected = False
        finally:
            h.connecting = False
            self.pub(f"train/hub/{h.addr}/state", h.state(), retain=True)

    def lost(self, h):
        if h.connected:
            log.warning("%s disconnected", h.addr)
        h.connected = False
        self.pub(f"train/hub/{h.addr}/state", h.state(), retain=True)

    def on_notify(self, h, data):
        bat = parse_battery(data)
        if bat is not None and bat != h.bat:
            h.bat = bat
            self.pub(f"train/hub/{h.addr}/state", h.state(), retain=True)

    # housekeeping
    def read_layout(self):
        try:
            layout = json.loads(Path(self.args.layout).read_text())
        except (OSError, ValueError):
            return
        wanted = {}
        for t in layout.get("trains", []):
            if t.get("hub"):
                wanted[t["hub"].upper()] = t.get("port", "A")
        if wanted != self.wanted:
            log.info("hubs in the layout: %s", ", ".join(wanted) or "none")
        self.wanted = wanted

    async def housekeeping(self):
        last_layout = last_state = 0.0
        while True:
            now = time.monotonic()
            if now - last_layout > 5:
                last_layout = now
                self.read_layout()
            for h in self.hubs.values():
                # stop any train whose controller has gone quiet
                if h.connected and h.power and now - h.last_cmd > WATCHDOG_S:
                    log.warning("%s: no command for %.0f s, stopping", h.addr, WATCHDOG_S)
                    h.power = 0
                    await self.write_power(h)
            if now - last_state > 5:
                last_state = now
                for h in self.hubs.values():
                    if h.addr in self.wanted or h.connected:
                        self.pub(f"train/hub/{h.addr}/state", h.state(), retain=True)
            await asyncio.sleep(0.5)

    async def run(self):
        self.loop = asyncio.get_running_loop()
        self.mqtt.connect_async(self.args.mqtt, self.args.mqtt_port, keepalive=30)
        self.mqtt.loop_start()
        if BleakScanner is None:
            raise SystemExit("bleak is not installed: sudo apt-get install python3-bleak")
        scanner = BleakScanner(detection_callback=self.on_advert)
        await scanner.start()
        log.info("listening for LEGO hubs")
        try:
            await self.housekeeping()
        finally:
            await scanner.stop()
            for h in self.hubs.values():
                if h.connected:
                    h.power = 0
                    await self.write_power(h, force=True)


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--mqtt", default="localhost")
    p.add_argument("--mqtt-port", type=int, default=1883)
    p.add_argument("--layout", default="/var/lib/train-ctrl/layout.json")
    p.add_argument("-v", "--verbose", action="store_true")
    a = p.parse_args()
    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(Service(a).run())


if __name__ == "__main__":
    main()
