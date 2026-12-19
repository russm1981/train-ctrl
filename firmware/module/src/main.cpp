// Train control module firmware.
// Adafruit ESP32-S3 Feather + train_control_module board, ESP-NOW link to the bridge.
#include <Arduino.h>
#include <ArduinoJson.h>
#include "config.h"
#include "settings.h"
#include "radio.h"
#include "power.h"
#include "detection.h"
#include "rfid.h"
#include "servos.h"
#include "signals.h"
#include "ota.h"

namespace {
uint32_t lastStatus = 0;
bool rebootPending = false;
uint32_t rebootAt = 0;
bool otaReportDue = false;
uint32_t buttonDownAt = 0;
bool buttonReported = false;

void replyCfg(bool ok, bool reboot, const char *err = nullptr) {
  JsonDocument d;
  d["t"] = "cfg";
  d["ok"] = ok ? 1 : 0;
  d["reboot"] = reboot ? 1 : 0;
  if (err) d["err"] = err;
  radio::send(d);
}

void sendStatus() {
  JsonDocument d;
  d["t"] = "st";
  if (power::gaugePresent()) {
    d["bat"] = power::batteryPct();
    d["mv"] = (int)(power::batteryV() * 1000);
  }
  d["up"] = millis() / 1000;
  d["rssi"] = radio::lastRssi();
  d["v5"] = power::boostOn() ? 1 : 0;
  radio::send(d);
}

void fillHello(JsonDocument &d) {
  d["ir"] = settings::cur.irCount;
  JsonArray ch = d["ch"].to<JsonArray>();
  for (auto &c : settings::cur.chain) ch.add(c.n);
  d["sv"] = servos::count();
  d["nfc"] = rfid::present() ? 1 : 0;
  d["pca"] = servos::hasPca() ? 1 : 0;
}

void onCommand(JsonObjectConst m) {
  const char *t = m["t"] | "";
  if (!strcmp(t, "servo")) {
    servos::command(m);
  } else if (!strcmp(t, "px")) {
    signals::setPixels(m);
  } else if (!strcmp(t, "bri")) {
    signals::setBrightness(m);
  } else if (!strcmp(t, "cfg")) {
    if (m["forget"] | 0) {
      settings::forget();
      replyCfg(true, true);
      rebootPending = true;
      rebootAt = millis() + 500;
      return;
    }
    JsonObjectConst set = m["set"];
    if (set.isNull()) { replyCfg(false, false, "no set"); return; }
    bool needReboot = false;
    bool ok = settings::merge(set, needReboot);
    replyCfg(ok, needReboot, ok ? nullptr : "save failed");
    if (ok && needReboot) { rebootPending = true; rebootAt = millis() + 500; }
  } else if (!strcmp(t, "reboot")) {
    rebootPending = true;
    rebootAt = millis() + 300;      // let the ack go out first
  } else if (!strcmp(t, "ident")) {
    signals::ident(m["ms"] | 5000);
  } else if (!strcmp(t, "ota")) {
    ota::request(m);
  } else if (!strcmp(t, "ping")) {
    // the ack is the answer
  } else if (!strcmp(t, "dbg")) {
    // tuning aid: raw sensor levels
    JsonDocument d;
    d["t"] = "dbg";
    JsonArray lv = d["lv"].to<JsonArray>();
    for (int i = 0; i < settings::cur.irCount; i++) lv.add(detection::level(i));
    d["occ"] = detection::occupiedMask();
    radio::send(d, false);
  }
  // anything else: already acked by the radio layer, ignored
}
}  // namespace

void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\nTrain module fw %s\n", FW_VERSION);
  settings::load();
  power::begin();
  signals::begin();
  servos::begin();
  detection::begin();
  rfid::begin();
  radio::begin(onCommand, fillHello);
  otaReportDue = true;
  pinMode(PIN_BUTTON, INPUT_PULLUP);
}

void loop() {
  radio::poll();
  detection::poll();
  rfid::poll();
  servos::poll();
  bool linkUp = radio::paired() && radio::msSinceHeard() < settings::cur.failsafeS * 1000UL;
  signals::poll(linkUp);
  power::poll();

  uint32_t now = millis();
  if (radio::paired() && now - lastStatus >= STATUS_MS) {
    lastStatus = now;
    sendStatus();
  }
  if (rebootPending && (int32_t)(now - rebootAt) >= 0) ESP.restart();
  if (otaReportDue && radio::paired()) { otaReportDue = false; ota::reportLastResult(); }
  ota::poll();

  // BOOT button: tell the host which module this is, and flash so you can see it was heard
  if (digitalRead(PIN_BUTTON) == LOW) {
    if (!buttonDownAt) buttonDownAt = now;
    if (!buttonReported && now - buttonDownAt > 60) {
      buttonReported = true;
      JsonDocument d;
      d["t"] = "btn";
      radio::send(d);
      signals::ident(1500);
    }
  } else {
    buttonDownAt = 0;
    buttonReported = false;
  }

  // Yield; the radio itself sleeps between listen windows (modem sleep).
  delay(2);
}
