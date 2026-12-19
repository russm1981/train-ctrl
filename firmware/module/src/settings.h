// Persistent settings: stored as one JSON document in NVS, merged from "cfg" commands.
#pragma once
#include <ArduinoJson.h>
#include "config.h"

struct SiteCfg {
  int8_t a = -1;        // first sensor index
  int8_t b = -1;        // second sensor index, -1 = single sensor site
  uint16_t mm = 64;     // sensor spacing (8 studs = 64 mm)
};

struct ServoCfg {
  uint16_t us0 = 1100;  // pulse for position 0
  uint16_t us1 = 1900;  // pulse for position 1
  uint16_t rate = 20;   // max change per 20 ms frame, in us (0 = jump)
  uint16_t hold = 300;  // ms to keep driving after reaching the target
};

struct ChainCfg {
  uint8_t n = 3;               // pixels in the chain
  uint8_t bri = 64;            // 0-255
  bool rgb = false;            // false = GRB order (SK6812/WS2812), true = RGB
  uint32_t failsafe = 0x200000; // colour shown on every pixel if the link is lost
};

struct Settings {
  // IR detection
  uint8_t irCount = 3;          // fitted sensors (J12 is DNP on the first board)
  uint16_t irHz = 500;          // sample rate
  uint16_t irSettleUs = 80;     // LED on -> read delay
  uint16_t irThr[MAX_IR] = {200, 200, 200, 200};  // ADC counts above baseline = occupied
  bool irInv[MAX_IR] = {false, false, false, false}; // true = occupied when reflection drops
  uint16_t irClearMs = 250;     // gaps shorter than this (between carriages) are ignored
  uint8_t siteCount = 2;
  SiteCfg sites[MAX_SITES];
  // NFC
  bool nfc = true;
  uint8_t nfcSensors = 0b0011;  // bitmask of sensors that arm the reader
  uint16_t nfcPollMs = 40;
  // Servos
  ServoCfg servo[MAX_SERVOS];
  // Signals
  ChainCfg chain[MAX_CHAINS];
  // Radio
  uint8_t channel = 1;
  uint16_t psWin = 20;          // ms radio listens...
  uint16_t psInt = 100;         // ...every this many ms (0 = power save off)
  uint16_t failsafeS = 30;
  char name[24] = "";
};

namespace settings {
extern Settings cur;
void load();                       // from NVS, or defaults
bool merge(JsonObjectConst set, bool &needReboot);   // apply + save
void forget();                     // wipe NVS (factory reset)
// bridge MAC is stored separately
bool loadBridge(uint8_t mac[6]);
void saveBridge(const uint8_t mac[6]);
}
