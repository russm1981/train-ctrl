# Firmware, relay and MQTT reference

There are three parts, and they all use one radio protocol (see `PROTOCOL.md`):

```
 Module (Feather S3) ──ESP-NOW──▶ Bridge (XIAO S3) ──UART──▶ Pi Zero 2 W: train_relay.py ──▶ Mosquitto
     IR, NFC, servos,              acks, retries,              serial ⇄ MQTT topics           your control
     signal LEDs                   pairing                                                     logic / UI
```

| Folder | What | Build |
|---|---|---|
| `module/` | Firmware for each battery module | PlatformIO, `pio run -t upload` |
| `bridge/` | Firmware for the XIAO ESP32S3 on the Pi's serial port | PlatformIO |
| `../pi/` | MQTT relay, web server, updater, installer | `sudo sh pi/install.sh` on the Pi |

Both firmwares were compile-tested against Arduino-ESP32 4.0 (pioarduino platform).
The relay was tested end to end against Mosquitto using a simulated bridge. None of
it has run on real hardware yet, so expect to tune the thresholds.

## Getting started

1. **Pi.** See the main README.
2. **Bridge.** Wire XIAO D6 (TX) to Pi GPIO15 (RXD), XIAO D7 (RX) to Pi GPIO14 (TXD),
   and connect GND. Flash `bridge/`. `mosquitto_sub -v -t 'train/#'` should then show
   `train/bridge/info`.
3. **Module.** Flash `module/`. On first boot it broadcasts `hello`, the bridge
   welcomes it, and you'll see `train/bridge/join <mac>` followed by
   `train/module/<mac>/hello`. or, easier, type the MAC into the module in the web designer and press Save.
4. **Try it.**
   ```
   mosquitto_pub -t train/module/junction-1/cmd/px    -m '{"c":0,"p":["FF0000","000000","000000"]}'
   mosquitto_pub -t train/module/junction-1/cmd/servo -m '{"i":0,"pos":1}'
   mosquitto_pub -t train/module/junction-1/cmd/ident -m '{"ms":5000}'
   ```

## MQTT topics

Module → host (`<id>` = alias or MAC):

| Topic | Payload | Retained |
|---|---|---|
| `train/module/<id>/online` | `1` / `0` (0 after 35 s of silence) | yes |
| `train/module/<id>/hello` | capabilities: `fw`, `ir`, `ch`, `sv`, `nfc`, `pca` | yes |
| `train/module/<id>/st` | `bat` %, `mv`, `up` s, `rssi`, `v5`, `rssi_bridge` | yes |
| `train/module/<id>/sensor/<n>` | `ON` / `OFF` | yes |
| `train/module/<id>/det` | `{"i":0,"on":1,"ms":…}` (every edge) | no |
| `train/module/<id>/site/<n>/pass` | `{"dir":1,"v":180,"len":420}`: mm/s and mm | no |
| `train/module/<id>/site/<n>/tag` | NFC UID hex | no |
| `train/module/<id>/servo/<n>/state` | final `pos` (0/1) or `us` | yes |
| `train/module/<id>/cfg` | reply to a cfg command | no |
| `train/module/<id>/btn` | the module's BOOT button was pressed (used to link it to the plan) | no |
| `train/module/<id>/txfail` | a command was not acknowledged | no |
| `train/bridge/status` | `online` / `offline` (last will) | yes |
| `train/bridge/join` | MAC of a module asking to pair | no |

Host → module: publish a JSON object to `train/module/<id>/cmd/<type>`. The types
are `servo`, `px`, `bri`, `cfg`, `ping`, `reboot`, `ident` and `dbg`; the fields are
listed in `PROTOCOL.md`. Raw bridge commands go to `train/bridge/cmd` (for example
`AUTO 0` to stop auto-pairing, or `WELCOME aabbccddeeff`).

When a module reboots, the relay automatically resends the last `px` and `bri` it
sent to that module, so signals come back without any work from your control logic.
Servos are not resent, because the module stores their positions itself.

## Module settings (`cfg`)

Send `{"set":{…}}` to `cmd/cfg`. Only the keys you send change, and they are stored
in flash. Keys marked ⟳ make the module reboot.

```json
{"set":{
  "name": "junction-1",
  "ir":    {"n":3, "hz":500, "settle":80, "thr":[200,200,200,200], "inv":[0,0,0,0], "clear":250},  ⟳
  "sites": [[0,1,64],[2,-1,0]],
  "nfc":   {"en":1, "sens":3, "poll":40},                                                   ⟳
  "servo": {"0":[1100,1900,20,300], "1":[1000,2000,0,300]},
  "chain": {"0":{"n":3,"bri":64,"rgb":0,"fs":"200000"}, "1":{"n":0}},                     ⟳
  "radio": {"ch":1, "win":20, "int":100, "fs":30}                                          ⟳
}}
```

* **ir**: `n` is the number of fitted sensors. `thr` is the ADC counts above the
  learned baseline that count as "occupied". `inv` flips a sensor to trigger on less
  reflection, for dark track over a pale baseboard. `clear` is the gap (ms) that must
  pass before a sensor reports clear, so gaps between carriages are ignored.
* **sites**: `[a, b, spacing_mm]`. With two sensors you get direction, speed and
  length; with `b = -1` the site is a single sensor.
* **nfc**: `sens` is a bitmask of sensors that switch the reader on (3 = sensors 0
  and 1).
* **servo**: `[us_pos0, us_pos1, ramp_us_per_20ms (0 = jump), hold_ms]`.
* **chain**: pixel count, brightness, colour order and failsafe colour.
* **radio**: channel (it must match the bridge, which is fixed at 1 in its source),
  the power-save listen window and interval in ms (`int` 0 turns power save off),
  and the failsafe timeout in seconds.

`{"forget":1}` wipes the settings back to defaults and reboots.

**Tuning the IR sensors:** send `cmd/dbg` with `{}` to read the raw levels from
`train/module/<id>/dbg` as `{"lv":[…],"occ":mask}`. Read it with a car over each
sensor and with the sensor clear, then set `thr` about halfway between the two.

## Behaviour notes

* **Radio latency.** In power save the module listens for 20 ms every 100 ms, so a
  command takes up to about 100 ms to arrive. Events from the module go out at once.
  For faster signals, set `"radio":{"int":0}`; this uses more battery.
* **5 V boost.** It is on only while a pixel is lit, a servo is moving or the NFC
  reader is armed. A signal showing any colour keeps the boost running, so the
  biggest battery saving is to show dark aspects where you can.
* **Failsafe.** If the module hears nothing from the bridge for 30 s, every pixel
  turns dim red until the link returns.
* **Low battery.** After five readings below 3.40 V, the module sends `lowbat`,
  switches everything off and goes into deep sleep. Press reset after charging.
