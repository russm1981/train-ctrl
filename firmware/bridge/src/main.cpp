// ESP-NOW <-> serial bridge for the train automation system.
// Seeed XIAO ESP32S3 wired to the Pi Zero 2 W UART. Never sleeps.
//
// Serial protocol (one line each, \n terminated). MACs are 12 lowercase hex digits.
//   bridge -> host
//     READY <mac> <channel> <fw>          after boot / INFO
//     RX <mac> <rssi> <json>              message from a module (acks and duplicates removed)
//     SENT <mac> <seq> OK|FAIL            outcome of a reliable TX
//     JOIN <mac>                          new module asked to pair (welcomed if AUTO 1)
//     ERR <text>
//   host -> bridge
//     TX <mac> <json>                     send; reliable (seq + retries) unless t is ack/welcome
//     BC <json>                           broadcast once, unreliable
//     WELCOME <mac>                       pair a module manually
//     AUTO 0|1                            auto-welcome new modules (default 1)
//     INFO
//     OTA {"u":url,"w":ssid,"k":password,"v":version}   update this bridge over Wi-Fi
//   bridge -> host (after an OTA reboot)
//     OTA OK|FAIL <version> <error>
#include <Arduino.h>
#include <WiFi.h>
#include <esp_wifi.h>
#include <esp_now.h>
#include <ArduinoJson.h>
#include <HTTPUpdate.h>
#include <Preferences.h>

#ifndef FW_VERSION
#define FW_VERSION "0.2.0-dev"
#endif

// ---- configuration ----
constexpr uint8_t CHANNEL = 1;
constexpr uint32_t HOST_BAUD = 460800;
constexpr int PIN_HOST_TX = 43;     // XIAO D6 -> Pi GPIO15 (RXD)
constexpr int PIN_HOST_RX = 44;     // XIAO D7 <- Pi GPIO14 (TXD)
constexpr int MSG_MAX = 250;
constexpr int MAX_PEERS = 20;       // ESP-NOW limit for unencrypted peers
constexpr int PEER_QUEUE = 8;
constexpr uint32_t RETRY_MS = 15;
constexpr uint32_t GIVE_UP_MS = 400;
constexpr int SEEN = 8;             // recent module seqs remembered for de-duplication

HardwareSerial &Host = Serial1;
const uint8_t BROADCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

struct Rx {
  uint8_t mac[6];
  int8_t rssi;
  uint16_t len;
  char data[MSG_MAX + 1];
};

struct Out {
  uint16_t len;
  uint16_t seq;
  char data[MSG_MAX];
};

struct Peer {
  bool used = false;
  uint8_t mac[6];
  uint32_t lastUse = 0;
  uint16_t txSeq = 1;
  uint16_t seen[SEEN] = {};
  uint8_t seenPos = 0;
  uint16_t lastHello = 0;
  uint32_t lastHelloAt = 0;
  // outgoing reliable messages, sent one at a time
  Out q[PEER_QUEUE];
  uint8_t qHead = 0, qLen = 0;
  bool inFlight = false;
  uint32_t firstTx = 0, lastTx = 0;
};

QueueHandle_t rxQueue;
Peer peers[MAX_PEERS];
bool autoWelcome = true;
char lineBuf[600];
size_t lineLen = 0;
char myMac[13];

// ---------- helpers ----------
void macStr(const uint8_t *m, char *out) {
  sprintf(out, "%02x%02x%02x%02x%02x%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
}

bool parseMac(const char *s, uint8_t *m) {
  if (strlen(s) != 12) return false;
  for (int i = 0; i < 6; i++) {
    char b[3] = {s[i * 2], s[i * 2 + 1], 0};
    char *end;
    m[i] = strtoul(b, &end, 16);
    if (*end) return false;
  }
  return true;
}

// Both the USB console and the Pi get every line, so you can watch with a laptop.
void out(const char *fmt, ...) {
  char buf[700];
  va_list ap;
  va_start(ap, fmt);
  vsnprintf(buf, sizeof(buf), fmt, ap);
  va_end(ap);
  Host.println(buf);
  Serial.println(buf);
}

Peer *findPeer(const uint8_t *mac, bool create) {
  Peer *freeSlot = nullptr, *oldest = nullptr;
  for (auto &p : peers) {
    if (p.used && !memcmp(p.mac, mac, 6)) { p.lastUse = millis(); return &p; }
    if (!p.used && !freeSlot) freeSlot = &p;
    if (p.used && !p.inFlight && (!oldest || p.lastUse < oldest->lastUse)) oldest = &p;
  }
  if (!create) return nullptr;
  Peer *p = freeSlot;
  if (!p) {                         // table full: recycle the least recently used idle peer
    if (!oldest) return nullptr;
    esp_now_del_peer(oldest->mac);
    p = oldest;
  }
  *p = Peer();
  p->used = true;
  p->txSeq = (esp_random() & 0x7FFF) + 1;   // random start: a module never mistakes a new command for an old one
  memcpy(p->mac, mac, 6);
  p->lastUse = millis();
  esp_now_peer_info_t info = {};
  memcpy(info.peer_addr, mac, 6);
  info.channel = 0;
  info.ifidx = WIFI_IF_STA;
  esp_now_add_peer(&info);
  return p;
}

void rawSend(const uint8_t *mac, const char *buf, size_t len) {
  esp_err_t e = esp_now_send(mac, (const uint8_t *)buf, len);
  if (e != ESP_OK) {
    char m[13];
    macStr(mac, m);
    out("ERR send %s %d", m, (int)e);
  }
}

void sendSmall(const uint8_t *mac, const char *json) { rawSend(mac, json, strlen(json)); }

void welcome(const uint8_t *mac) {
  findPeer(mac, true);
  sendSmall(mac, "{\"t\":\"welcome\"}");
}

// ---------- radio receive ----------
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len <= 0 || len > MSG_MAX) return;
  Rx r;
  memcpy(r.mac, info->src_addr, 6);
  r.rssi = info->rx_ctrl ? info->rx_ctrl->rssi : 0;
  r.len = len;
  memcpy(r.data, data, len);
  r.data[len] = 0;
  xQueueSend(rxQueue, &r, 0);
}

void handleRx(Rx &r) {
  char mac[13];
  macStr(r.mac, mac);
  JsonDocument doc;
  if (deserializeJson(doc, r.data, r.len)) {
    out("ERR bad json from %s", mac);
    return;
  }
  const char *t = doc["t"] | "";
  bool broadcastHello = !strcmp(t, "hello") && !doc["s"].is<int>();

  if (broadcastHello) {             // pairing beacon
    if (!findPeer(r.mac, false)) out("JOIN %s", mac);
    if (autoWelcome) welcome(r.mac);
    return;
  }

  Peer *p = findPeer(r.mac, true);
  if (!p) return;

  if (!strcmp(t, "ack")) {
    uint16_t s = doc["s"] | 0;
    if (p->inFlight && p->qLen && p->q[p->qHead].seq == s) {
      out("SENT %s %u OK", mac, s);
      p->inFlight = false;
      p->qHead = (p->qHead + 1) % PEER_QUEUE;
      p->qLen--;
    }
    return;
  }

  if (doc["s"].is<int>()) {
    uint16_t s = doc["s"];
    char ack[32];
    snprintf(ack, sizeof(ack), "{\"t\":\"ack\",\"s\":%u}", s);
    sendSmall(r.mac, ack);
    if (!strcmp(t, "hello")) {
      // a module (re)booted: its sequence numbers restart, so forget the old ones
      if (p->lastHello == s && millis() - p->lastHelloAt < 2000) return;   // retry of the same hello
      p->lastHello = s;
      p->lastHelloAt = millis();
      memset(p->seen, 0, sizeof(p->seen));
      p->seenPos = 0;
    } else {
      for (auto v : p->seen)
        if (v == s) return;         // duplicate: acked again, not forwarded
    }
    p->seen[p->seenPos] = s;
    p->seenPos = (p->seenPos + 1) % SEEN;
    doc.remove("s");
  }
  char json[MSG_MAX + 1];
  serializeJson(doc, json, sizeof(json));
  out("RX %s %d %s", mac, r.rssi, json);
}

// ---------- reliable transmit ----------
void queueReliable(Peer *p, JsonDocument &doc) {
  char mac[13];
  macStr(p->mac, mac);
  if (p->qLen == PEER_QUEUE) {
    out("SENT %s 0 FAIL", mac);     // queue full
    return;
  }
  uint16_t seq = p->txSeq++;
  if (!p->txSeq) p->txSeq = 1;
  doc["s"] = seq;
  Out &o = p->q[(p->qHead + p->qLen) % PEER_QUEUE];
  o.len = serializeJson(doc, o.data, sizeof(o.data));
  if (!o.len || o.len >= sizeof(o.data)) { out("ERR too long for %s", mac); return; }
  o.seq = seq;
  p->qLen++;
}

void serviceTx() {
  uint32_t now = millis();
  for (auto &p : peers) {
    if (!p.used || !p.qLen) continue;
    Out &o = p.q[p.qHead];
    if (!p.inFlight) {
      p.inFlight = true;
      p.firstTx = p.lastTx = now;
      rawSend(p.mac, o.data, o.len);
    } else if (now - p.firstTx > GIVE_UP_MS) {
      char mac[13];
      macStr(p.mac, mac);
      out("SENT %s %u FAIL", mac, o.seq);
      p.inFlight = false;
      p.qHead = (p.qHead + 1) % PEER_QUEUE;
      p.qLen--;
    } else if (now - p.lastTx >= RETRY_MS) {
      p.lastTx = now;
      rawSend(p.mac, o.data, o.len);
    }
  }
}

// ---------- over-the-air update ----------
void otaResult(bool ok, const char *v, const char *err) {
  Preferences p;
  p.begin("ota", false);
  p.putBool("ok", ok); p.putString("v", v); p.putString("err", err);
  p.end();
}

void bridgeOta(const char *url, const char *ssid, const char *pass, const char *version) {
  if (!*url || !*ssid) { out("ERR OTA needs u and w"); return; }
  out("OTA START %s", version);
  esp_now_deinit();
  WiFi.disconnect(true);
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, pass);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 20000) delay(100);
  if (WiFi.status() != WL_CONNECTED) { otaResult(false, version, "wifi"); ESP.restart(); }
  WiFiClient client;
  httpUpdate.rebootOnUpdate(false);
  t_httpUpdate_return r = httpUpdate.update(client, url, FW_VERSION);
  otaResult(r == HTTP_UPDATE_OK, version, r == HTTP_UPDATE_OK ? "" : httpUpdate.getLastErrorString().c_str());
  delay(100);
  ESP.restart();
}

// ---------- host commands ----------
void handleLine(char *line) {
  char *sp = strchr(line, ' ');
  char *arg = sp ? sp + 1 : (char *)"";
  if (sp) *sp = 0;

  if (!strcmp(line, "TX")) {
    char *sp2 = strchr(arg, ' ');
    if (!sp2) { out("ERR TX needs mac and json"); return; }
    *sp2 = 0;
    uint8_t mac[6];
    if (!parseMac(arg, mac)) { out("ERR bad mac %s", arg); return; }
    JsonDocument doc;
    if (deserializeJson(doc, sp2 + 1)) { out("ERR bad json"); return; }
    const char *t = doc["t"] | "";
    Peer *p = findPeer(mac, true);
    if (!p) { out("ERR peer table full"); return; }
    if (!strcmp(t, "ack") || !strcmp(t, "welcome")) {
      char buf[MSG_MAX];
      size_t n = serializeJson(doc, buf, sizeof(buf));
      rawSend(mac, buf, n);
    } else {
      queueReliable(p, doc);
    }
  } else if (!strcmp(line, "BC")) {
    sendSmall(BROADCAST, arg);
  } else if (!strcmp(line, "WELCOME")) {
    uint8_t mac[6];
    if (parseMac(arg, mac)) welcome(mac); else out("ERR bad mac %s", arg);
  } else if (!strcmp(line, "AUTO")) {
    autoWelcome = atoi(arg) != 0;
    out("AUTO %d", autoWelcome);
  } else if (!strcmp(line, "INFO")) {
    out("READY %s %u %s", myMac, CHANNEL, FW_VERSION);
  } else if (!strcmp(line, "OTA")) {
    JsonDocument d;
    if (deserializeJson(d, arg)) { out("ERR bad json"); return; }
    bridgeOta(d["u"] | "", d["w"] | "", d["k"] | "", d["v"] | "");
  } else if (*line) {
    out("ERR unknown %s", line);
  }
}

void readHost(Stream &s) {
  while (s.available()) {
    char c = s.read();
    if (c == '\r') continue;
    if (c == '\n') {
      lineBuf[lineLen] = 0;
      if (lineLen) handleLine(lineBuf);
      lineLen = 0;
    } else if (lineLen < sizeof(lineBuf) - 1) {
      lineBuf[lineLen++] = c;
    }
  }
}

void setup() {
  Serial.begin(115200);
  Host.setRxBufferSize(2048);
  Host.begin(HOST_BAUD, SERIAL_8N1, PIN_HOST_RX, PIN_HOST_TX);
  rxQueue = xQueueCreate(32, sizeof(Rx));

  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  esp_wifi_set_channel(CHANNEL, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_ps(WIFI_PS_NONE);
  uint8_t m[6];
  esp_wifi_get_mac(WIFI_IF_STA, m);
  macStr(m, myMac);
  if (esp_now_init() != ESP_OK) out("ERR esp_now_init");
  esp_now_register_recv_cb(onRecv);
  esp_now_peer_info_t b = {};
  memcpy(b.peer_addr, BROADCAST, 6);
  b.ifidx = WIFI_IF_STA;
  esp_now_add_peer(&b);
  out("READY %s %u %s", myMac, CHANNEL, FW_VERSION);
  Preferences p;
  p.begin("ota", false);
  if (p.isKey("ok")) {
    out("OTA %s %s %s", p.getBool("ok") ? "OK" : "FAIL", p.getString("v").c_str(), p.getString("err").c_str());
    p.clear();
  }
  p.end();
}

void loop() {
  Rx r;
  while (xQueueReceive(rxQueue, &r, 0) == pdTRUE) handleRx(r);
  readHost(Host);
  serviceTx();
  delay(1);
}
