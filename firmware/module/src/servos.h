// Point servos: two on the board (LEDC) plus up to 16 on an optional PCA9685.
// Moves are queued and run one at a time to limit the current drawn from the boost.
#pragma once
#include <ArduinoJson.h>

namespace servos {
void begin();
void poll();
bool command(JsonObjectConst msg);   // "servo" command
int count();                          // usable servos
bool hasPca();
}
