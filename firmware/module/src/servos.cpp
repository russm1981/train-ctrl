#include "servos.h"
#include <Wire.h>
#include <Preferences.h>
#include <Adafruit_PWMServoDriver.h>
#include "config.h"
#include "settings.h"
#include "power.h"
#include "radio.h"

namespace servos {

namespace {
constexpr int QUEUE = 24;
constexpr uint32_t FRAME_MS = 20;
constexpr uint32_t POWER_SETTLE_MS = 20;

struct Move { uint8_t i; int8_t pos; uint16_t us; };

Adafruit_PWMServoDriver pca(PCA9685_ADDR, Wire);
bool havePca = false;
Move queue[QUEUE];
int qHead = 0, qLen = 0;

bool active = false;
Move cur;
float nowUs = 0;
uint32_t lastFrame = 0, reachedAt = 0;
bool reached = false;
uint16_t lastUs[MAX_SERVOS];      // last commanded pulse, start point for ramps
Preferences prefs;

uint16_t dutyFor(uint16_t us) {   // 14-bit duty at 50 Hz (20000 us period)
  return (uint32_t)us * 16383 / 20000;
}

void writeUs(int i, uint16_t us) {
  if (i < 2) ledcWrite(PIN_SERVO[i], dutyFor(us));
  else if (havePca) pca.writeMicroseconds(i - 2, us);
}

void attach(int i) {
  if (i < 2) ledcAttach(PIN_SERVO[i], 50, 14);
}

void detach(int i) {
  if (i < 2) {
    ledcDetach(PIN_SERVO[i]);
    pinMode(PIN_SERVO[i], OUTPUT);
    digitalWrite(PIN_SERVO[i], LOW);   // no pulses: servo goes limp and silent
  } else if (havePca) {
    pca.setPWM(i - 2, 0, 4096);        // full off
  }
}

bool valid(int i) { return i >= 0 && (i < 2 || (havePca && i < MAX_SERVOS)); }

void start(const Move &m) {
  cur = m;
  active = true;
  reached = false;
  power::need(power::NEED_SERVO, true);
  digitalWrite(PIN_SERVO_PWR_EN, HIGH);
  delay(POWER_SETTLE_MS);
  attach(m.i);
  nowUs = lastUs[m.i];
  writeUs(m.i, (uint16_t)nowUs);
  lastFrame = millis();
}

void finish() {
  detach(cur.i);
  digitalWrite(PIN_SERVO_PWR_EN, LOW);
  power::need(power::NEED_SERVO, false);
  active = false;
  lastUs[cur.i] = cur.us;
  prefs.begin("servo", false);
  char key[6];
  snprintf(key, sizeof(key), "u%d", cur.i);
  prefs.putUShort(key, cur.us);
  prefs.end();
  JsonDocument d;
  d["t"] = "servo";
  d["i"] = cur.i;
  if (cur.pos >= 0) d["pos"] = cur.pos; else d["us"] = cur.us;
  d["done"] = 1;
  radio::send(d);
}
}  // namespace

void begin() {
  pinMode(PIN_SERVO_PWR_EN, OUTPUT);
  digitalWrite(PIN_SERVO_PWR_EN, LOW);
  for (int i = 0; i < 2; i++) {
    pinMode(PIN_SERVO[i], OUTPUT);
    digitalWrite(PIN_SERVO[i], LOW);
  }
  Wire.beginTransmission(PCA9685_ADDR);
  havePca = Wire.endTransmission() == 0;
  if (havePca) {
    pca.begin();
    pca.setOscillatorFrequency(25000000);
    pca.setPWMFreq(50);
    for (int k = 0; k < 16; k++) pca.setPWM(k, 0, 4096);
  }
  prefs.begin("servo", true);
  for (int i = 0; i < MAX_SERVOS; i++) {
    char key[6];
    snprintf(key, sizeof(key), "u%d", i);
    const ServoCfg &c = settings::cur.servo[i];
    lastUs[i] = prefs.getUShort(key, (c.us0 + c.us1) / 2);
  }
  prefs.end();
  Serial.printf("Servos: 2 onboard%s\n", havePca ? " + 16 on PCA9685" : "");
}

bool command(JsonObjectConst m) {
  int i = m["i"] | -1;
  if (!valid(i)) return false;
  Move mv{(uint8_t)i, -1, 0};
  const ServoCfg &c = settings::cur.servo[i];
  if (m["pos"].is<int>()) {
    mv.pos = m["pos"].as<int>() ? 1 : 0;
    mv.us = mv.pos ? c.us1 : c.us0;
  } else if (m["us"].is<int>()) {
    mv.us = constrain(m["us"].as<int>(), 500, 2500);
  } else {
    return false;
  }
  // a newer command for the same servo replaces any queued one
  for (int k = 0; k < qLen; k++) {
    Move &q = queue[(qHead + k) % QUEUE];
    if (q.i == i) { q = mv; return true; }
  }
  if (qLen == QUEUE) return false;
  queue[(qHead + qLen++) % QUEUE] = mv;
  return true;
}

void poll() {
  uint32_t now = millis();
  if (!active) {
    if (!qLen) return;
    Move m = queue[qHead];
    qHead = (qHead + 1) % QUEUE;
    qLen--;
    start(m);
    return;
  }
  if (now - lastFrame < FRAME_MS) return;
  lastFrame = now;
  if (!reached) {
    const ServoCfg &c = settings::cur.servo[cur.i];
    float step = c.rate ? c.rate : 10000;
    float diff = cur.us - nowUs;
    if (fabsf(diff) <= step) { nowUs = cur.us; reached = true; reachedAt = now; }
    else nowUs += diff > 0 ? step : -step;
    writeUs(cur.i, (uint16_t)nowUs);
  } else if (now - reachedAt >= settings::cur.servo[cur.i].hold) {
    finish();
  }
}

int count() { return havePca ? MAX_SERVOS : 2; }
bool hasPca() { return havePca; }

}  // namespace servos
