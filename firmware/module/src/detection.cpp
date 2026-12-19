#include "detection.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include "config.h"
#include "settings.h"
#include "radio.h"

namespace detection {

namespace {
struct Edge {
  uint8_t sensor;
  bool on;
  uint32_t us;      // micros() at the start of the edge
};

struct SensorState {
  float baseline = 0;     // reflection level with no train
  bool baselineSet = false;
  bool occ = false;       // debounced state reported
  uint8_t onRun = 0;      // consecutive samples above threshold
  uint32_t runStartUs = 0;
  uint32_t lastOnUs = 0;  // last sample that was above threshold
  volatile int level = 0;
};

struct SiteState {
  int8_t first = -1;      // which sensor of the pair triggered first (0 = a, 1 = b)
  uint32_t t1 = 0, t2 = 0, firstClear = 0;
  bool gotSecond = false, firstCleared = false;
};

QueueHandle_t edges;
SensorState st[MAX_IR];
SiteState sites[MAX_SITES];
volatile uint8_t occMask = 0;
constexpr uint8_t DEBOUNCE = 3;   // samples to declare "occupied"

void sampleTask(void *) {
  const Settings &cfg = settings::cur;
  const TickType_t period = pdMS_TO_TICKS(max(1, 1000 / (int)cfg.irHz));
  TickType_t wake = xTaskGetTickCount();
  int off[MAX_IR], on[MAX_IR];
  for (;;) {
    vTaskDelayUntil(&wake, period);
    int n = cfg.irCount;
    for (int i = 0; i < n; i++) off[i] = analogRead(PIN_IR_RX[i]);
    digitalWrite(PIN_IR_PULSE, HIGH);
    delayMicroseconds(cfg.irSettleUs);
    for (int i = 0; i < n; i++) on[i] = analogRead(PIN_IR_RX[i]);
    digitalWrite(PIN_IR_PULSE, LOW);
    uint32_t now = micros();

    for (int i = 0; i < n; i++) {
      SensorState &s = st[i];
      // more reflected IR pulls the collector down, so off - on rises with reflection
      float refl = (float)(off[i] - on[i]);
      if (!s.baselineSet) { s.baseline = refl; s.baselineSet = true; }
      float d = cfg.irInv[i] ? (s.baseline - refl) : (refl - s.baseline);
      s.level = (int)d;
      bool above = d > cfg.irThr[i];
      bool below = d < cfg.irThr[i] / 2;      // hysteresis

      if (!s.occ) {
        s.baseline += (refl - s.baseline) / 512.0f;   // track slow ambient drift only while clear
        if (above) {
          if (s.onRun++ == 0) s.runStartUs = now;
          if (s.onRun >= DEBOUNCE) {
            s.occ = true;
            s.lastOnUs = now;
            Edge e{(uint8_t)i, true, s.runStartUs};
            xQueueSend(edges, &e, 0);
          }
        } else {
          s.onRun = 0;
        }
      } else {
        if (!below) s.lastOnUs = now;
        // clear only after a gap longer than irClearMs (ignores gaps between carriages)
        if (now - s.lastOnUs > (uint32_t)cfg.irClearMs * 1000) {
          s.occ = false;
          s.onRun = 0;
          Edge e{(uint8_t)i, false, s.lastOnUs};
          xQueueSend(edges, &e, 0);
        }
      }
    }
    uint8_t m = 0;
    for (int i = 0; i < n; i++)
      if (st[i].occ) m |= 1 << i;
    occMask = m;
  }
}

void sendPass(int site, int dir, uint32_t v, uint32_t len) {
  JsonDocument d;
  d["t"] = "pass";
  d["site"] = site;
  d["dir"] = dir;
  d["v"] = v;
  d["len"] = len;
  radio::send(d);
}

void siteEdge(int si, const Edge &e) {
  const SiteCfg &c = settings::cur.sites[si];
  if (c.b < 0) return;   // single-sensor site: the det messages are enough
  int which = (e.sensor == c.a) ? 0 : (e.sensor == c.b) ? 1 : -1;
  if (which < 0) return;
  SiteState &s = sites[si];

  if (e.on) {
    if (s.first < 0) {                       // train arrives
      s = SiteState();
      s.first = which;
      s.t1 = e.us;
    } else if (which != s.first && !s.gotSecond) {
      s.gotSecond = true;
      s.t2 = e.us;
    }
  } else {
    if (s.first < 0) return;
    if (which == s.first && !s.firstCleared) {
      s.firstCleared = true;
      s.firstClear = e.us;
    }
    bool bothClear = !occupied(c.a) && !occupied(c.b);
    if (bothClear) {
      if (s.gotSecond && s.t2 > s.t1) {
        uint32_t dt = s.t2 - s.t1;
        uint32_t v = (uint64_t)c.mm * 1000000ULL / dt;                  // mm/s
        uint32_t occUs = s.firstCleared ? s.firstClear - s.t1 : 0;
        uint32_t len = (uint64_t)v * occUs / 1000000ULL;                // mm
        sendPass(si, s.first == 0 ? 1 : -1, v, len);
      } else {
        sendPass(si, 0, 0, 0);   // only one sensor saw it: train stopped or reversed
      }
      s.first = -1;
    }
  }
}
}  // namespace

void begin() {
  pinMode(PIN_IR_PULSE, OUTPUT);
  digitalWrite(PIN_IR_PULSE, LOW);
  analogReadResolution(12);
  for (int i = 0; i < settings::cur.irCount; i++) {
    pinMode(PIN_IR_RX[i], INPUT);
    analogSetPinAttenuation(PIN_IR_RX[i], ADC_11db);
  }
  edges = xQueueCreate(32, sizeof(Edge));
  if (settings::cur.irCount > 0)
    xTaskCreatePinnedToCore(sampleTask, "ir", 4096, nullptr, 5, nullptr, 1);
}

void poll() {
  Edge e;
  while (xQueueReceive(edges, &e, 0) == pdTRUE) {
    JsonDocument d;
    d["t"] = "det";
    d["i"] = e.sensor;
    d["on"] = e.on ? 1 : 0;
    d["ms"] = e.us / 1000;
    radio::send(d);
    for (int si = 0; si < settings::cur.siteCount; si++) siteEdge(si, e);
  }
}

bool occupied(int sensor) {
  return sensor >= 0 && sensor < MAX_IR && (occMask & (1 << sensor));
}
uint8_t occupiedMask() { return occMask; }
int level(int sensor) { return (sensor >= 0 && sensor < MAX_IR) ? st[sensor].level : 0; }

}  // namespace detection
