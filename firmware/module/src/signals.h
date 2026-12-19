// Signal LED chains (SK6812/WS2812) with per-pixel flashing and a link-loss failsafe.
#pragma once
#include <ArduinoJson.h>

namespace signals {
void begin();
void poll(bool linkUp);           // call from loop(): flashing, failsafe
bool setPixels(JsonObjectConst msg);   // "px" command
bool setBrightness(JsonObjectConst msg); // "bri" command
void ident(uint32_t ms);          // flash the Feather's onboard NeoPixel
}
