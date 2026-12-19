#include "ota.h"
#include <WiFi.h>
#include <esp_now.h>
#include <HTTPUpdate.h>
#include <Preferences.h>
#include "config.h"
#include "radio.h"

namespace ota {

namespace {
String url, ssid, pass, version;
uint32_t startAt = 0;
bool pending = false;

void saveResult(bool ok, const char *err) {
  Preferences p;
  p.begin("ota", false);
  p.putBool("ok", ok);
  p.putString("err", err ? err : "");
  p.putString("v", version);
  p.end();
}

void run() {
  Serial.printf("OTA: %s from %s\n", version.c_str(), url.c_str());
  // everything that draws current off, the radio over to Wi-Fi
  digitalWrite(PIN_SERVO_PWR_EN, LOW);
  esp_now_deinit();
  WiFi.disconnect(true);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(ssid.c_str(), pass.c_str());
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 20000) delay(100);
  if (WiFi.status() != WL_CONNECTED) {
    saveResult(false, "wifi");
    ESP.restart();
  }
  WiFiClient client;
  httpUpdate.rebootOnUpdate(false);
  // The Pi sends an x-MD5 header; HTTPUpdate checks the image against it before switching.
  t_httpUpdate_return r = httpUpdate.update(client, url, FW_VERSION);
  if (r == HTTP_UPDATE_OK) saveResult(true, nullptr);
  else if (r == HTTP_UPDATE_NO_UPDATES) saveResult(true, "same version");
  else saveResult(false, httpUpdate.getLastErrorString().c_str());
  delay(100);
  ESP.restart();
}
}  // namespace

void request(JsonObjectConst m) {
  url = m["u"] | "";
  ssid = m["w"] | "";
  pass = m["k"] | "";
  version = m["v"] | "";
  if (!url.length() || !ssid.length()) return;
  pending = true;
  startAt = millis() + 400;   // let the ack reach the bridge first
}

void poll() {
  if (pending && (int32_t)(millis() - startAt) >= 0) run();
}

void reportLastResult() {
  Preferences p;
  p.begin("ota", true);
  bool have = p.isKey("ok");
  bool ok = p.getBool("ok", false);
  String err = p.getString("err", ""), v = p.getString("v", "");
  p.end();
  if (!have) return;
  JsonDocument d;
  d["t"] = "ota";
  d["ok"] = ok ? 1 : 0;
  d["fw"] = FW_VERSION;
  if (v.length()) d["want"] = v;
  if (err.length()) d["err"] = err;
  radio::send(d);
  Preferences w;
  w.begin("ota", false);
  w.clear();
  w.end();
}

}  // namespace ota
