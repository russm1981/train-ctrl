#include "power.h"
#include <Arduino.h>
#include <Wire.h>
#include <Adafruit_MAX1704X.h>
#include <ArduinoJson.h>
#include "config.h"
#include "radio.h"

namespace power {

namespace {
Adafruit_MAX17048 gauge;
bool haveGauge = false;
uint8_t demand = 0;
float volts = 0;
int pct = -1;
uint32_t lastRead = 0;
uint8_t lowCount = 0;

void readGauge() {
  if (!haveGauge) return;
  float v = gauge.cellVoltage();
  if (v > 1.0f && v < 5.0f) volts = v;   // ignore the odd bad read
  pct = constrain((int)gauge.cellPercent(), 0, 100);
}

void shutdown() {
  JsonDocument d;
  d["t"] = "lowbat";
  d["mv"] = (int)(volts * 1000);
  radio::send(d);
  uint32_t until = millis() + 500;       // give the message time to be acked
  while (millis() < until) { radio::poll(); delay(5); }
  digitalWrite(PIN_BOOST_EN, LOW);
  digitalWrite(PIN_SERVO_PWR_EN, LOW);
  Serial.println("Battery low - deep sleep");
  Serial.flush();
  esp_deep_sleep_start();                // no wake source: needs a reset or a charge + reset
}
}  // namespace

void begin() {
  pinMode(PIN_BOOST_EN, OUTPUT);
  digitalWrite(PIN_BOOST_EN, LOW);
  Wire.begin(PIN_SDA, PIN_SCL);
  haveGauge = gauge.begin(&Wire);
  if (haveGauge) {
    gauge.setActivityThreshold(0.15);
    readGauge();
  }
  Serial.printf("Fuel gauge %s, %.2f V\n", haveGauge ? "found" : "missing", volts);
}

void poll() {
  if (millis() - lastRead < 2000) return;
  lastRead = millis();
  readGauge();
  // voltage sags under load, so need several low readings in a row
  if (haveGauge && volts > 0 && volts < LOW_BATTERY_V) {
    if (++lowCount >= 5) shutdown();
  } else {
    lowCount = 0;
  }
}

void need(Need who, bool on) {
  uint8_t before = demand;
  if (on) demand |= who; else demand &= ~who;
  if (!before && demand) {
    digitalWrite(PIN_BOOST_EN, HIGH);
    delay(BOOST_SETTLE_MS);
  } else if (before && !demand) {
    digitalWrite(PIN_BOOST_EN, LOW);
  }
}

bool boostOn() { return demand != 0; }
float batteryV() { return volts; }
int batteryPct() { return pct; }
bool gaugePresent() { return haveGauge; }

}  // namespace power
