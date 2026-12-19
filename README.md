# train-ctrl

DIY automation for LEGO® trains, in the style of 4DBrix nControl: battery-powered
wireless modules that detect and identify trains and drive points and signals, a
Raspberry Pi that runs everything, and a browser app for designing the layout, placing
modules around it and running it, either in simulation or live.

```
 Module (ESP32-S3 Feather) ─ESP-NOW─▶ Bridge (XIAO ESP32S3) ─UART─▶ Pi Zero 2 W ─▶ browser (tablet / PC)
   IR sensors, PN5180 NFC,            acks, retries,               Mosquitto, relay,     track designer,
   servos, signal LEDs                pairing                      web server, updater   simulator, controller
```

**Setup site:** https://russm1981.github.io/train-ctrl/ (setup guide, simulator, firmware flashing from the browser and a config generator). It is rebuilt from `site/` and `web/` on every push to `main`.

## What's here

| Folder | What |
|---|---|
| `web/` | The app: track designer, module placement, simulator, controller, system page. Plain ES modules, no build step |
| `pi/` | Pi services: `train_relay.py` (serial ⇄ MQTT), `train_web.py` (web server, layout store, firmware for updates), `train_hubs.py` (Powered Up hubs over Bluetooth), `train_update.py` (auto-update with rollback, then `post_update.sh`), systemd units, installer |
| `firmware/module` | Module firmware (PlatformIO) |
| `firmware/bridge` | Bridge firmware (PlatformIO) |
| `firmware/PROTOCOL.md` | The radio protocol. `firmware/README.md` has the MQTT topics and module settings |
| `site/` | The GitHub Pages setup guide; `.github/workflows/pages.yml` adds the simulator and flashable firmware |
| `tests/` | Headless geometry and simulation test (`node tests/sim.test.mjs`) |

## The app

Open it from the Pi at `http://<pi-address>/`. You can also open `web/index.html`
from any static web server to use it as a simulator only.

* **Track.** Build from the palette:
  * **Pieces:** LEGO (straight, R40 curves, switches) first, then third party (half and quarter straights, wide curves R56–R120, the 90° crossing).
  * **Snapping:** pieces snap at the yellow connector and loops close by themselves.
  * **Overlaps are refused:** a piece that would overlap other track isn't placed, and the pieces in the way flash red. Real track can only meet at its ends, or cross at a crossing piece.
  * **Keys:** **F** flip, **T** turn around, **R** rotate group, **Del** delete. Drag a piece to move its group.
  * **Parts list:** links to BrickLink.
  * **Switch geometry** is LEGO's real one, so a switch plus an R40 return curve gives the standard 16-stud spacing.
* **Stations and level crossings.**
  * **Platforms:** a platform piece is one track piece long. Drag it beside a straight or curve (the spots where it fits light up green), and keep adding pieces until the platform is long enough. Click a platform on the plan to name its station, set how long trains stop, or delete it.
  * **Level crossings:** a level crossing is a track piece. Like every switch, it shows an empty circle where a servo can go.
* **Modules.** Add one and give it a name, then drag its parts onto the plan from the list:
  * **Parts:** up to 3 detectors, 1 NFC reader, 2 signal strings of up to 5 signals each, and 2 servos.
  * **Signals:** start as 3-light and stand on the side you drop them, facing trains that keep them on their left. Click one to make it face both ways, switch it to 2-light or move it to the other string.
  * **Detector with each signal:** every signal gets a detector just past it, added automatically, because that's how the controller knows a train has passed it.
  * **Detector pairs:** two detectors close together become a pair, which measures direction and speed.
  * **NFC:** the NFC reader drops onto one of the module's detectors.
  * **Servos:** drop into the circle on a set of points or a level crossing. A crossing's lights go on that module's signal string.
  * **Cables:** cable runs are drawn as dashed lines and turn red over 50 cm.
  * **Checks:** the panel lists anything that won't work, such as a signal with no detector past it.
  * **Linking a real module:** with the Pi running, press the BOOT button on the Feather and pick which module on the plan it is. From then on the module gets the settings that match the plan whenever it connects, and whenever you save. It only restarts if something actually changed.
* **Trains** (Trains tab). Add each train and choose a simplified icon: steam, diesel, electric, high-speed, shunter or tram, with coaches, wagons, containers or tanks and a colour. **Read tag** pairs its NFC tag: run the loco over any reader. **Find hubs** pairs its Powered Up hub: switch the hub on and press its green button. Choose motor port A or B, whether the motor runs backwards, and whether it calls at stations.
* **Driving.** Each train is on **Auto** or **Manual**.
  * **Auto:** the controller drives it from signal to signal, slowing for amber, stopping for red and calling at stations. It reverses at buffer stops.
  * **Manual:** you drive with a throttle, and a red signal still stops the train.
  * **Position between sensors:** the controller estimates it from the power it has sent, and every sensor confirms it. Trains stop short of a red signal by a margin that grows with the distance since the last sensor. A sensor pair measures speed and corrects each train's calibration. If an expected sensor doesn't report, the train is stopped as lost.
  * **The Pi end:** `train_hubs.py` talks to the hubs over Bluetooth and stops any train that has had no command for 5 seconds, so closing the browser stops the trains.
* **Run.**
  * In **Simulation**, virtual trains run on your layout. Virtual modules behave like
    the firmware: the 250 ms clear filter, pass timing, NFC arming and servo travel,
    all over the same MQTT topics as the real thing.
  * In **Live layout**, the same controller drives the real modules.
  * In both, track is split into sections at detection sites. Signals protect the
    sections up to the next signal: red if any is occupied, if points are moving or
    if the route is set against the train; amber if the next signal is red or the
    line ends. With automatic routing on, points are set for the train that has been
    waiting longest, and a train is sent to the other platform when its own is full.
  * Click points to switch them; shift-click a section to correct occupancy.
* **System.** Shows the Pi's software version and lets you check for and install
  updates. Lists modules with firmware, battery and signal strength, with an
  **Update** button for each.

## Install on the Pi

1. Raspberry Pi OS Lite (Bookworm or later) on a Pi Zero 2 W, on your Wi-Fi.
2. Enable the UART: `sudo raspi-config` → Interface Options → Serial Port → login shell
   **No**, hardware **Yes**. Add `dtoverlay=miniuart-bt` and `core_freq=250` to
   `/boot/firmware/config.txt`, so the full UART is on GPIO14/15 for the bridge (460800
   baud) and Bluetooth keeps working for the train hubs. Reboot. (The installer does this
   too, and changes an old `disable-bt` line.)
3. Wire the bridge: XIAO D6 (TX) → Pi GPIO15 (RXD), XIAO D7 (RX) → Pi GPIO14 (TXD), GND → GND.
4. Install:
   ```sh
   git clone https://github.com/russm1981/train-ctrl.git
   cd train-ctrl
   sudo sh pi/install.sh
   ```
5. Edit `/etc/train-ctrl/config.yaml`:
   * **Wi-Fi details:** used only to send to modules during a firmware update.
   * **GitHub token:** only needed while this repository is private. Use a fine-grained
     token with read-only *Contents* access to train-ctrl.

   Then run `sudo systemctl restart train-relay`.

## Updates

**Pi software.** Every night, `train-update.timer` asks GitHub for the latest release.
If it is newer than the running version (and `auto_update` is on), it:

1. downloads `train-ctrl.tar.gz` and checks its SHA-256;
2. unpacks it into `/opt/train-ctrl/releases/<version>`;
3. switches the `current` link and restarts the relay and web server;
4. confirms both came back on the new version; if not, it switches back to the previous
   release.

You can also check or update from the System page. The last three releases are kept.

**Making a release.** Bump `VERSION` and push a tag (`git tag v0.3.0 && git push --tags`).
GitHub Actions builds both firmwares, runs the tests and publishes the release that
the Pis pick up.

**Module and bridge firmware.** Each release carries `module.bin` and `bridge.bin`, and
the Pi serves them at `/fw/`. **Update** on the System page sends the module an `ota`
command containing the image URL and your Wi-Fi details. The module then:

1. leaves ESP-NOW and joins your Wi-Fi;
2. downloads the image;
3. checks it against the MD5 the Pi sends;
4. writes it to its spare app slot and reboots;
5. reports the result.

While it updates, the module's signals go dark and its points hold where they are. A
failed download leaves the old firmware running. The bridge updates the same way:
publish anything to `train/bridge/cmd/ota`.

> The Wi-Fi password travels over ESP-NOW unencrypted, only at the moment of an
> update. Turn on ESP-NOW encryption (PMK/LMK) before you rely on this somewhere you
> don't trust the people around you.

## Status

Everything here builds and the simulation test passes. What has been tested:

* firmware compiled against Arduino-ESP32 4.0;
* the web app run in Chrome;
* relay → Mosquitto → browser → controller → bridge commands, end to end with a
  simulated bridge;
* the updater's install and rollback, offline.

Not yet run on real boards or real hubs: the Bluetooth hub service is written to the
LEGO Wireless Protocol 3.0 and its messages are unit-tested, but it hasn't met a hub.
Not done yet: running the controller on the Pi with no browser open.
