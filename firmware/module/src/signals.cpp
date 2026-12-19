#include "signals.h"
#include <Adafruit_NeoPixel.h>
#include "config.h"
#include "settings.h"
#include "power.h"

namespace signals {

namespace {
struct Chain {
  Adafruit_NeoPixel *strip = nullptr;
  uint8_t n = 0;
  uint32_t colour[MAX_PIXELS] = {};
  uint16_t flashMask = 0;
  uint16_t per = 500;
  bool dirty = true;
};

Chain chains[MAX_CHAINS];
bool failsafe = false;
bool flashPhase = true;
uint32_t phaseAt = 0;
Adafruit_NeoPixel onboard(1, PIN_ONBOARD_PIXEL, NEO_GRB + NEO_KHZ800);
uint32_t identUntil = 0;

bool anyLit() {
  for (auto &c : chains)
    for (int i = 0; i < c.n; i++)
      if (failsafe || c.colour[i]) return true;
  return false;
}

void show() {
  bool lit = anyLit();
  if (lit) power::need(power::NEED_PIXELS, true);   // pixels need 5 V before data arrives
  for (int ci = 0; ci < MAX_CHAINS; ci++) {
    Chain &c = chains[ci];
    if (!c.strip) continue;
    for (int i = 0; i < c.n; i++) {
      uint32_t col;
      if (failsafe) col = settings::cur.chain[ci].failsafe;
      else if ((c.flashMask >> i) & 1) col = flashPhase ? c.colour[i] : 0;
      else col = c.colour[i];
      c.strip->setPixelColor(i, col);
    }
    c.strip->show();
    c.dirty = false;
  }
  if (!lit) power::need(power::NEED_PIXELS, false);  // all dark: boost can go off
}
}  // namespace

void begin() {
  for (int ci = 0; ci < MAX_CHAINS; ci++) {
    const ChainCfg &cfg = settings::cur.chain[ci];
    Chain &c = chains[ci];
    c.n = cfg.n;
    if (!c.n) continue;
    c.strip = new Adafruit_NeoPixel(c.n, PIN_CHAIN[ci], (cfg.rgb ? NEO_RGB : NEO_GRB) + NEO_KHZ800);
    c.strip->begin();
    c.strip->setBrightness(cfg.bri);
  }
  pinMode(PIN_ONBOARD_PIXEL_PWR, OUTPUT);
  digitalWrite(PIN_ONBOARD_PIXEL_PWR, LOW);
  show();
}

void poll(bool linkUp) {
  uint32_t now = millis();
  if (failsafe == linkUp) {          // link state changed
    failsafe = !linkUp;
    for (auto &c : chains) c.dirty = true;
  }
  // one shared flash clock keeps all flashing aspects in step
  uint16_t per = 500;
  bool flashing = false;
  for (auto &c : chains)
    if (c.flashMask) { flashing = true; per = c.per; }
  if (flashing && !failsafe && now - phaseAt >= per) {
    phaseAt = now;
    flashPhase = !flashPhase;
    for (auto &c : chains) if (c.flashMask) c.dirty = true;
  }
  bool dirty = false;
  for (auto &c : chains) dirty |= c.dirty;
  if (dirty) show();

  if (identUntil) {
    bool on = ((now / 150) & 1) && (int32_t)(identUntil - now) > 0;
    onboard.setPixelColor(0, on ? 0x0040FF : 0);
    onboard.show();
    if ((int32_t)(identUntil - now) <= 0) {
      identUntil = 0;
      digitalWrite(PIN_ONBOARD_PIXEL_PWR, LOW);
    }
  }
}

bool setPixels(JsonObjectConst m) {
  int ci = m["c"] | 0;
  if (ci < 0 || ci >= MAX_CHAINS || !chains[ci].strip) return false;
  Chain &c = chains[ci];
  int o = m["o"] | 0;
  int i = o;
  for (JsonVariantConst v : m["p"].as<JsonArrayConst>()) {
    if (i >= c.n) break;
    const char *hex = v.as<const char *>();
    c.colour[i++] = hex ? (strtoul(hex, nullptr, 16) & 0xFFFFFF) : 0;
  }
  if (m["fl"].is<JsonArrayConst>()) {
    // fl replaces the flash set for the pixels this message covered
    uint16_t covered = 0;
    for (int k = o; k < i; k++) covered |= 1 << k;
    c.flashMask &= ~covered;
    for (JsonVariantConst v : m["fl"].as<JsonArrayConst>()) {
      int k = v.as<int>();
      if (k >= 0 && k < c.n) c.flashMask |= 1 << k;
    }
  } else {
    for (int k = o; k < i; k++) c.flashMask &= ~(1 << k);
  }
  c.per = constrain((int)(m["per"] | 500), 100, 5000);
  c.dirty = true;
  return true;
}

bool setBrightness(JsonObjectConst m) {
  int ci = m["c"] | 0;
  if (ci < 0 || ci >= MAX_CHAINS || !chains[ci].strip) return false;
  chains[ci].strip->setBrightness(constrain((int)(m["v"] | 64), 0, 255));
  chains[ci].dirty = true;
  return true;
}

void ident(uint32_t ms) {
  digitalWrite(PIN_ONBOARD_PIXEL_PWR, HIGH);
  onboard.begin();
  onboard.setBrightness(40);
  identUntil = millis() + constrain(ms, 100UL, 60000UL);
}

}  // namespace signals
