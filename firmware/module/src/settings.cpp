#include "settings.h"
#include <Preferences.h>

namespace settings {

Settings cur;
static JsonDocument stored;   // the saved overrides (only keys the host has set)
static Preferences prefs;

static uint32_t hexColour(const char *s, uint32_t dflt) {
  if (!s) return dflt;
  return strtoul(s, nullptr, 16) & 0xFFFFFF;
}

// Build `cur` from defaults + the stored overrides.
static void apply() {
  Settings s;   // defaults from the struct
  s.sites[0] = {0, 1, 64};    // site 0: sensors 0 and 1 as a pair, 8 studs apart
  s.sites[1] = {2, -1, 0};    // site 1: sensor 2 on its own

  if (const char *n = stored["name"]) strlcpy(s.name, n, sizeof(s.name));

  JsonObjectConst ir = stored["ir"];
  if (!ir.isNull()) {
    s.irCount = constrain((int)(ir["n"] | s.irCount), 0, MAX_IR);
    s.irHz = constrain((int)(ir["hz"] | s.irHz), 50, 1000);
    s.irSettleUs = constrain((int)(ir["settle"] | s.irSettleUs), 10, 500);
    s.irClearMs = ir["clear"] | s.irClearMs;
    JsonArrayConst thr = ir["thr"], inv = ir["inv"];
    for (int i = 0; i < MAX_IR; i++) {
      if (i < (int)thr.size()) s.irThr[i] = thr[i];
      if (i < (int)inv.size()) s.irInv[i] = inv[i].as<int>() != 0;
    }
  }
  JsonArrayConst sites = stored["sites"];
  if (!sites.isNull()) {
    s.siteCount = min((int)sites.size(), MAX_SITES);
    for (int i = 0; i < s.siteCount; i++) {
      JsonArrayConst e = sites[i];
      s.sites[i].a = e[0] | -1;
      s.sites[i].b = e[1] | -1;
      s.sites[i].mm = e[2] | 64;
    }
  }
  JsonObjectConst nfc = stored["nfc"];
  if (!nfc.isNull()) {
    s.nfc = (nfc["en"] | 1) != 0;
    s.nfcSensors = nfc["sens"] | s.nfcSensors;
    s.nfcPollMs = constrain((int)(nfc["poll"] | s.nfcPollMs), 10, 1000);
  }
  for (JsonPairConst kv : stored["servo"].as<JsonObjectConst>()) {
    int i = atoi(kv.key().c_str());
    if (i < 0 || i >= MAX_SERVOS) continue;
    JsonArrayConst v = kv.value();
    s.servo[i].us0 = constrain((int)(v[0] | 1100), 500, 2500);
    s.servo[i].us1 = constrain((int)(v[1] | 1900), 500, 2500);
    s.servo[i].rate = v[2] | 20;
    s.servo[i].hold = v[3] | 300;
  }
  for (JsonPairConst kv : stored["chain"].as<JsonObjectConst>()) {
    int i = atoi(kv.key().c_str());
    if (i < 0 || i >= MAX_CHAINS) continue;
    JsonObjectConst c = kv.value();
    s.chain[i].n = constrain((int)(c["n"] | s.chain[i].n), 0, MAX_PIXELS);
    s.chain[i].bri = c["bri"] | s.chain[i].bri;
    s.chain[i].rgb = (c["rgb"] | 0) != 0;
    s.chain[i].failsafe = hexColour(c["fs"], s.chain[i].failsafe);
  }
  JsonObjectConst r = stored["radio"];
  if (!r.isNull()) {
    s.channel = constrain((int)(r["ch"] | s.channel), 1, 13);
    s.psWin = r["win"] | s.psWin;
    s.psInt = r["int"] | s.psInt;
    s.failsafeS = r["fs"] | s.failsafeS;
  }
  cur = s;
}

void load() {
  prefs.begin("train", true);
  String js = prefs.getString("cfg", "{}");
  prefs.end();
  if (deserializeJson(stored, js) != DeserializationError::Ok) stored.to<JsonObject>();
  apply();
}

bool merge(JsonObjectConst set, bool &needReboot) {
  needReboot = false;
  for (JsonPairConst kv : set) {
    const char *k = kv.key().c_str();
    String before;
    serializeJson(stored[k], before);
    if (kv.value().is<JsonObjectConst>() && stored[k].is<JsonObject>()) {
      // objects merge key by key, so sending {"ir":{"n":3}} keeps tuned thresholds
      JsonObject dst = stored[k].as<JsonObject>();
      for (JsonPairConst e : kv.value().as<JsonObjectConst>()) {
        if (e.value().is<JsonObjectConst>() && dst[e.key()].is<JsonObject>()) {
          JsonObject d2 = dst[e.key()].as<JsonObject>();
          for (JsonPairConst e2 : e.value().as<JsonObjectConst>()) d2[e2.key()] = e2.value();
        } else {
          dst[e.key()] = e.value();
        }
      }
    } else {
      stored[k] = kv.value();
    }
    String after;
    serializeJson(stored[k], after);
    // only a real change to these needs a restart (the host may resend the same settings often)
    if (before != after && (!strcmp(k, "radio") || !strcmp(k, "ir") || !strcmp(k, "nfc") || !strcmp(k, "chain"))) needReboot = true;
  }
  String js;
  serializeJson(stored, js);
  prefs.begin("train", false);
  bool ok = prefs.putString("cfg", js) > 0;
  prefs.end();
  apply();
  return ok;
}

void forget() {
  prefs.begin("train", false);
  prefs.clear();
  prefs.end();
  stored.clear();
  apply();
}

bool loadBridge(uint8_t mac[6]) {
  prefs.begin("train", true);
  size_t n = prefs.getBytes("bridge", mac, 6);
  prefs.end();
  return n == 6;
}

void saveBridge(const uint8_t mac[6]) {
  prefs.begin("train", false);
  prefs.putBytes("bridge", mac, 6);
  prefs.end();
}

}  // namespace settings
