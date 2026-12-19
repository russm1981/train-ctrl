# Train automation radio protocol (v1)

All radio messages are compact JSON objects, at most 250 bytes, sent over ESP-NOW
on a fixed Wi-Fi channel (default 1). Every message has a type field `t`.

## Reliability

* Messages marked **(R)** carry a sequence number `s` and must be acknowledged by
  the receiver with `{"t":"ack","s":<seq>}`.
* The sender retries every 40 ms (module) or 15 ms (bridge) until acked, giving up
  after 8 tries (module) or 400 ms (bridge).
* A receiver that sees the same `s` twice from the same sender re-sends the ack but
  does not act on the message again.
* Modules run ESP-NOW in power-save mode (radio listens for `win` ms every `int` ms,
  default 20/100). The bridge never sleeps, so its retries land inside a module's
  listening window within ~100 ms.

## Pairing

1. A module with no stored bridge broadcasts `hello` every 2 s.
2. The bridge answers with a unicast `welcome`. The module stores the bridge MAC in
   flash, switches on power save and sends `hello` once more (unicast, R).
3. A module that has a stored bridge sends `hello` (R) on boot. If it gets no ack it
   falls back to broadcasting.

## Module -> bridge

| t | R | Fields | Meaning |
|---|---|---|---|
| `hello` | R* | `fw`, `ir` (sensors), `ch` ([pixels chain 0, chain 1]), `sv` (servos), `nfc` (0/1), `pca` (0/1) | Boot / pairing announcement |
| `det` | R | `i` sensor, `on` 1/0, `ms` module uptime of the edge | Sensor became occupied / clear |
| `pass` | R | `site`, `dir` (+1 a->b, -1 b->a, 0 unknown), `v` mm/s, `len` mm | A train fully passed a sensor pair |
| `tag` | R | `site`, `uid` hex | NFC tag read while the site was occupied |
| `servo` | R | `i`, `pos` 0/1 or `us`, `done` 1 | Servo finished moving |
| `st` | R | `bat` %, `mv` battery mV, `up` s, `rssi` dBm of last bridge frame, `v5` 5 V on | Heartbeat every 10 s |
| `lowbat` | R | `mv` | Battery critical; module shutting down |
| `cfg` | R | `ok` 1/0, `reboot` 1/0, `err` | Reply to a cfg command |
| `ota` | R | `ok` 1/0, `fw`, `want`, `err` | Sent once after the reboot that follows an update |
| `ack` | - | `s` | Acknowledges a bridge command |

## Bridge -> module

| t | R | Fields | Meaning |
|---|---|---|---|
| `welcome` | - | - | Pairing reply |
| `ack` | - | `s` | Acknowledges a module message |
| `servo` | R | `i`, `pos` 0/1 **or** `us` 500-2500 | Move servo (queued, one at a time) |
| `px` | R | `c` chain, `o` first pixel (default 0), `p` list of `"RRGGBB"` hex colours, `fl` list of pixel indices to flash (optional), `per` flash half-period ms (default 500) | Set signal pixels |
| `bri` | R | `c`, `v` 0-255 | Chain brightness |
| `cfg` | R | `set` object of settings to merge (see README), or `forget`:1 | Change and save settings / factory reset |
| `ping` | R | - | Link check (ack only) |
| `reboot` | R | - | Restart after acking |
| `ident` | R | `ms` | Flash the Feather's onboard LED to find the module |
| `ota` | R | `u` firmware URL on the Pi, `w` Wi-Fi SSID, `k` Wi-Fi password, `v` version | Join Wi-Fi, download and flash the image (checked against the Pi's `x-MD5` header), reboot. The relay fills these in from `/etc/train-ctrl/config.yaml` |
| `dbg` | R | - | Module replies (unreliably) with `{"t":"dbg","lv":[raw levels],"occ":mask}` for sensor tuning |

Unknown types are acked and ignored, so old firmware tolerates new commands.

## Failsafe

If a module hears nothing from the bridge (no ack, no command) for `fs` seconds
(default 30), it shows each chain's failsafe pattern (default: every pixel dim red)
until the link returns. The host should resend signal states after a module's
`hello`.
