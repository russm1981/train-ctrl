// ESP-NOW link to the bridge: pairing, power save, acks and retries.
#pragma once
#include <ArduinoJson.h>

namespace radio {
using Handler = void (*)(JsonObjectConst msg);
using HelloFiller = void (*)(JsonDocument &hello);   // adds capability fields

void begin(Handler onCommand, HelloFiller filler);
void announce();                     // send hello now (e.g. after a cfg change)
void poll();                         // call from loop()

// Send a message. `reliable` adds a sequence number and retries until acked.
// The JsonDocument must hold an object with "t" set.
bool send(JsonDocument &doc, bool reliable = true);

bool paired();
uint32_t msSinceHeard();             // since anything arrived from the bridge
int8_t lastRssi();
}
