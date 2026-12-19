#include "radio.h"
#include <WiFi.h>
#include <esp_wifi.h>
#include <esp_now.h>
#include "config.h"
#include "settings.h"

namespace radio {

namespace {
const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
constexpr int OUTBOX = 10;
constexpr int MAX_TRIES = 8;
constexpr uint32_t RETRY_MS = 40;

struct Rx {
  uint8_t mac[6];
  int8_t rssi;
  uint16_t len;
  char data[MSG_MAX + 1];
};

struct Pending {
  bool used = false;
  uint16_t seq = 0;
  uint8_t tries = 0;
  uint32_t next = 0;
  uint16_t len = 0;
  char data[MSG_MAX];
};

QueueHandle_t rxQueue;
Handler handler = nullptr;
HelloFiller helloFiller = nullptr;
uint8_t bridge[6];
bool havePeer = false;
bool isPaired = false;
uint16_t txSeq = 1;
int32_t lastCmdSeq = -1;
uint32_t heardAt = 0;
int8_t rssi = 0;
uint32_t lastHello = 0;
uint8_t helloFails = 0;
Pending outbox[OUTBOX];

void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len <= 0 || len > MSG_MAX) return;
  Rx r;
  memcpy(r.mac, info->src_addr, 6);
  r.rssi = info->rx_ctrl ? info->rx_ctrl->rssi : 0;
  r.len = len;
  memcpy(r.data, data, len);
  r.data[len] = 0;
  xQueueSend(rxQueue, &r, 0);   // called from the Wi-Fi task: never block
}

void addPeer(const uint8_t mac[6]) {
  if (esp_now_is_peer_exist(mac)) return;
  esp_now_peer_info_t p = {};
  memcpy(p.peer_addr, mac, 6);
  p.channel = 0;               // current channel
  p.ifidx = WIFI_IF_STA;
  p.encrypt = false;
  esp_now_add_peer(&p);
}

void powerSave(bool on) {
  if (on && settings::cur.psInt > 0) {
    esp_wifi_set_ps(WIFI_PS_MIN_MODEM);
    esp_now_set_wake_window(settings::cur.psWin);
    esp_wifi_connectionless_module_set_wake_interval(settings::cur.psInt);
  } else {
    esp_wifi_set_ps(WIFI_PS_NONE);
  }
}

void rawSend(const uint8_t *mac, const char *buf, size_t len) {
  esp_now_send(mac, (const uint8_t *)buf, len);
}

void sendAck(const uint8_t *mac, uint16_t seq) {
  char buf[32];
  int n = snprintf(buf, sizeof(buf), "{\"t\":\"ack\",\"s\":%u}", seq);
  rawSend(mac, buf, n);
}

void sendHello(bool broadcastIt);

void handleRx(const Rx &r) {
  JsonDocument doc;
  if (deserializeJson(doc, r.data, r.len)) return;
  const char *t = doc["t"] | "";

  if (!strcmp(t, "welcome")) {
    // pair (or re-pair) with whoever answered
    if (!havePeer || memcmp(bridge, r.mac, 6)) {
      memcpy(bridge, r.mac, 6);
      settings::saveBridge(bridge);
      addPeer(bridge);
      havePeer = true;
    }
    isPaired = true;
    helloFails = 0;
    heardAt = millis();
    rssi = r.rssi;
    powerSave(true);
    sendHello(false);
    return;
  }

  if (!havePeer || memcmp(r.mac, bridge, 6)) return;   // ignore strangers
  heardAt = millis();
  rssi = r.rssi;
  isPaired = true;

  if (!strcmp(t, "ack")) {
    uint16_t s = doc["s"] | 0;
    for (auto &p : outbox)
      if (p.used && p.seq == s) p.used = false;
    return;
  }

  // a command from the bridge
  if (doc["s"].is<int>()) {
    uint16_t s = doc["s"];
    sendAck(r.mac, s);
    if ((int32_t)s == lastCmdSeq) return;   // duplicate after a lost ack
    lastCmdSeq = s;
  }
  if (handler) handler(doc.as<JsonObjectConst>());
}

void sendHello(bool broadcastIt) {
  JsonDocument d;
  d["t"] = "hello";
  d["fw"] = FW_VERSION;
  if (settings::cur.name[0]) d["name"] = settings::cur.name;
  if (helloFiller) helloFiller(d);
  if (broadcastIt) {
    char buf[MSG_MAX];
    size_t n = serializeJson(d, buf, sizeof(buf));
    rawSend(BROADCAST, buf, n);
  } else {
    send(d, true);
  }
}
}  // namespace

void begin(Handler onCommand, HelloFiller filler) {
  handler = onCommand;
  txSeq = (esp_random() & 0x7FFF) + 1;
  helloFiller = filler;
  rxQueue = xQueueCreate(12, sizeof(Rx));
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(settings::cur.channel, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_ps(WIFI_PS_NONE);   // listen fully until paired
  if (esp_now_init() != ESP_OK) {
    Serial.println("ESP-NOW init failed");
    return;
  }
  esp_now_register_recv_cb(onRecv);
  addPeer(BROADCAST);
  havePeer = settings::loadBridge(bridge);
  if (havePeer) {
    addPeer(bridge);
    powerSave(true);
    sendHello(false);
  } else {
    sendHello(true);
  }
  lastHello = millis();
  Serial.printf("Radio up on channel %u, MAC %s, bridge %s\n", settings::cur.channel,
                WiFi.macAddress().c_str(), havePeer ? "stored" : "none (pairing)");
}

void poll() {
  Rx r;
  while (xQueueReceive(rxQueue, &r, 0) == pdTRUE) handleRx(r);

  uint32_t now = millis();
  // retries
  for (auto &p : outbox) {
    if (!p.used || (int32_t)(now - p.next) < 0) continue;
    if (p.tries >= MAX_TRIES) {
      p.used = false;
      if (!strncmp(p.data, "{\"t\":\"hello\"", 12) && ++helloFails >= 2) {
        isPaired = false;          // bridge gone or replaced: fall back to broadcasting
        powerSave(false);
      }
      continue;
    }
    rawSend(bridge, p.data, p.len);
    p.tries++;
    p.next = now + RETRY_MS;
  }
  // pairing beacon
  if (!isPaired && now - lastHello > HELLO_BROADCAST_MS) {
    lastHello = now;
    sendHello(true);
  }
}

bool send(JsonDocument &doc, bool reliable) {
  if (!havePeer) return false;
  uint16_t seq = 0;
  if (reliable) {
    seq = txSeq++;
    if (txSeq == 0) txSeq = 1;
    doc["s"] = seq;
  }
  char buf[MSG_MAX];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  if (n == 0 || n >= sizeof(buf)) return false;
  if (!reliable) {
    rawSend(bridge, buf, n);
    return true;
  }
  Pending *slot = nullptr;
  for (auto &p : outbox)
    if (!p.used) { slot = &p; break; }
  if (!slot) {                       // full: drop the oldest
    slot = &outbox[0];
    for (auto &p : outbox)
      if (p.seq < slot->seq) slot = &p;
  }
  slot->used = true;
  slot->seq = seq;
  slot->tries = 1;
  slot->len = n;
  memcpy(slot->data, buf, n);
  slot->next = millis() + RETRY_MS;
  rawSend(bridge, buf, n);
  return true;
}

void announce() { sendHello(!isPaired); }
bool paired() { return isPaired; }
uint32_t msSinceHeard() { return millis() - heardAt; }
int8_t lastRssi() { return rssi; }

}  // namespace radio
