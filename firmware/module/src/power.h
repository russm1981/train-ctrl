// 5 V boost control (on only while something needs it) and battery monitoring.
#pragma once
#include <stdint.h>

namespace power {
enum Need : uint8_t { NEED_PIXELS = 1, NEED_SERVO = 2, NEED_NFC = 4, NEED_IDENT = 8 };

void begin();
void poll();                      // battery checks, low-battery shutdown
void need(Need who, bool on);     // ask for / release 5 V; blocks BOOST_SETTLE_MS when switching on
bool boostOn();
float batteryV();
int batteryPct();
bool gaugePresent();
}
