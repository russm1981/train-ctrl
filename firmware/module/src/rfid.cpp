#include "rfid.h"
#include <Arduino.h>
#include <SPI.h>
#include <ArduinoJson.h>
#include <PN5180.h>
#include <PN5180ISO14443.h>
#include "config.h"
#include "settings.h"
#include "detection.h"
#include "power.h"
#include "radio.h"

namespace rfid {

namespace {
PN5180ISO14443 nfc(PIN_NFC_NSS, PIN_NFC_BUSY, PIN_NFC_RST);
bool found = false;
bool armed = false;
uint32_t clearSince = 0, lastPoll = 0;
constexpr uint32_t DISARM_MS = 1000;
constexpr int MAX_SEEN = 8;
uint8_t seen[MAX_SEEN][10];
uint8_t seenLen[MAX_SEEN];
int seenCount = 0;

// which site does the reader belong to? the first site that uses an arming sensor
int siteForReader() {
  const Settings &s = settings::cur;
  for (int i = 0; i < s.siteCount; i++) {
    int a = s.sites[i].a, b = s.sites[i].b;
    if ((a >= 0 && (s.nfcSensors >> a) & 1) || (b >= 0 && (s.nfcSensors >> b) & 1)) return i;
  }
  return 0;
}

void arm() {
  power::need(power::NEED_NFC, true);
  digitalWrite(PIN_NFC_RST, HIGH);
  nfc.reset();
  nfc.setupRF();
  armed = true;
  seenCount = 0;
}

void disarm() {
  nfc.setRF_off();
  digitalWrite(PIN_NFC_RST, LOW);       // reset = lowest current
  power::need(power::NEED_NFC, false);
  armed = false;
}

bool alreadySeen(const uint8_t *uid, int len) {
  for (int i = 0; i < seenCount; i++)
    if (seenLen[i] == len && !memcmp(seen[i], uid, len)) return true;
  if (seenCount < MAX_SEEN) {
    memcpy(seen[seenCount], uid, len);
    seenLen[seenCount++] = len;
  }
  return false;
}
}  // namespace

void begin() {
  if (!settings::cur.nfc) return;
  power::need(power::NEED_NFC, true);
  nfc.begin();
  nfc.reset();
  uint8_t ver[2] = {0, 0};
  nfc.readEEprom(FIRMWARE_VERSION, ver, sizeof(ver));
  found = ver[1] != 0 && ver[1] != 0xFF;
  Serial.printf("PN5180 %s (fw %u.%u)\n", found ? "found" : "missing", ver[1], ver[0]);
  digitalWrite(PIN_NFC_RST, LOW);
  power::need(power::NEED_NFC, false);
}

void poll() {
  if (!found) return;
  uint32_t now = millis();
  bool wanted = detection::occupiedMask() & settings::cur.nfcSensors;
  if (wanted) {
    clearSince = 0;
    if (!armed) arm();
  } else if (armed) {
    if (!clearSince) clearSince = now;
    if (now - clearSince > DISARM_MS) disarm();
  }
  if (!armed || now - lastPoll < settings::cur.nfcPollMs) return;
  lastPoll = now;

  uint8_t uid[10];
  int8_t len = nfc.readCardSerial(uid);
  if (len < 4) {
    // a failed read can leave the reader in a bad state: reset the RF only
    if (len < 0) { nfc.reset(); nfc.setupRF(); }
    return;
  }
  if (alreadySeen(uid, len)) return;
  char hex[21];
  for (int i = 0; i < len; i++) sprintf(hex + i * 2, "%02X", uid[i]);
  JsonDocument d;
  d["t"] = "tag";
  d["site"] = siteForReader();
  d["uid"] = hex;
  radio::send(d);
}

bool present() { return found; }

}  // namespace rfid
