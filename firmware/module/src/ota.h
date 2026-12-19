// Over-the-air update: leave ESP-NOW, join Wi-Fi, download the image from the Pi, reboot.
#pragma once
#include <ArduinoJson.h>

namespace ota {
void request(JsonObjectConst msg);   // "ota" command: {u: url, w: ssid, k: password, v: version}
void poll();                          // runs the update once the ack has gone out
void reportLastResult();              // after boot: tell the host how the last update went
}
