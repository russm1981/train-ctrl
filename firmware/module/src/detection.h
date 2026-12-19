// IR train detection: pulsed TCRT5000 sampling, occupancy, sensor pairs (direction, speed, length).
#pragma once
#include <stdint.h>

namespace detection {
void begin();
void poll();                      // call from loop(): turns sensor edges into radio messages
bool occupied(int sensor);
uint8_t occupiedMask();
// latest raw reading (off - on, baseline-corrected) for tuning
int level(int sensor);
}
